import axios from 'axios'
import type { AxiosInstance } from 'axios'
import { apiClient, getAccessToken } from '#/shared/lib/axios'
import { queryClient } from '#/integrations/tanstack-query/root-provider'

const MEROSHARE_BASE = 'https://webbackend.cdsc.com.np/api'
const REQUEST_TIMEOUT = 30_000

// MeroShare does not expose a dedicated field for mutual fund / scheme NFOs —
// they come back with the same shareTypeName ("IPO"), shareGroupName
// ("Ordinary Shares") and subGroup ("For General Public") as an ordinary
// company IPO (e.g. "Muktinath Mutual Fund 2"). Debentures are already
// excluded by shareGroupName. Mutual funds are reliably distinguished by
// face value instead: mutual fund/scheme units are issued at Rs. 10 per
// unit, while ordinary company shares are usually issued around Rs. 100 per
// unit but can vary (slightly below par or well above it for book-built
// offerings). A low threshold (below Rs. 20) is used instead of matching
// par exactly, so it only ever catches mutual funds and never an ordinary
// company IPO priced away from par. This requires an extra detail call per
// candidate issue since sharePerUnit is only present on the IPO detail
// response, not the applicable-issues list.
const MUTUAL_FUND_SHARE_PER_UNIT_CUTOFF = 20

export interface MeroShareOwnDetail {
  demat: string
  boid: string
  name: string
  clientCode: string
  [key: string]: unknown
}

export interface MeroShareClientBoid {
  boid: string
  bankCode: string
  [key: string]: unknown
}

export interface MeroShareIpo {
  companyShareId: number
  companyName: string
  shareTypeName: string
  issueManager: string
  minUnit: number
  maxUnit: number
  issueOpenDate: string
  issueCloseDate: string
  [key: string]: unknown
}

export interface MeroShareApplicableIssueResponse {
  object?: MeroShareIpo[]
  [key: string]: unknown
}

export type MeroShareApplicationListStatus =
  | 'BLOCKED_APPROVE'
  | 'TRANSACTION_SUCCESS'
  | 'BLOCK_FAILED'

export interface MeroShareApplicationListItem {
  companyShareId: number
  subGroup: string
  scrip: string
  companyName: string
  shareTypeName: 'IPO' | 'FPO'
  shareGroupName: string
  statusName: MeroShareApplicationListStatus
  applicantFormId: number
}

export interface MeroShareApplicationListResponse {
  object?: MeroShareApplicationListItem[]
  totalCount: number
}

export interface MeroShareApplicationDetail {
  applicantFormId: number
  companyShareId: number
  statusName: string
  statusDescription: string
  receivedKitta?: number
  appliedKitta?: number
  meroshareRemark?: string
  reasonOrRemark?: string
  reason?: string
  [key: string]: unknown
}

export interface MeroShareBankDetail {
  id: string
  accountNumber: string
  accountBranchId: number
  accountTypeId: number
  bank:
    | { id: number; [key: string]: unknown }
    | Array<{ id: number; [key: string]: unknown }>
  branch:
    | { id: number; [key: string]: unknown }
    | Array<{ id: number; [key: string]: unknown }>
  [key: string]: unknown
}

export interface MeroShareBankListItem {
  id: number
  code: string
  name: string
  [key: string]: unknown
}

export interface MeroShareBankCustomerCode {
  id: number
  accountNumber: string
  accountBranchId: number
  accountTypeId: number
  [key: string]: unknown
}

export interface MeroSharePortfolioItem {
  currentBalance: number
  lastTransactionPrice: string
  previousClosingPrice: string
  script: string
  scriptDesc: string
  valueAsOfLastTransactionPrice: string
  valueAsOfPreviousClosingPrice: string
  valueOfLastTransPrice: number
  valueOfPrevClosingPrice: number
}

export interface MeroSharePortfolioResponse {
  meroShareMyPortfolio: MeroSharePortfolioItem[]
  totalItems: number
  totalValueAsOfLastTransactionPrice: string
  totalValueAsOfPreviousClosingPrice: string
  totalValueOfLastTransPrice: number
  totalValueOfPrevClosingPrice: number
}

export interface ApplyIpoPayload {
  accountBranchId: number
  accountNumber: string
  accountTypeId: number
  appliedKitta: number
  bankId: number
  boid: string
  companyShareId: number
  crnNumber: string
  customerId: number
  demat: string
  transactionPIN: string
}

export interface MeroShareAuthResponse {
  statusCode: number
  passwordPolicyChanged: boolean
  passwordExpired: boolean
  changePassword: boolean
  accountExpired: boolean
  dematExpired: boolean
  message: string
  isTransactionPINNotSetBefore: boolean
  isTransactionPINReset: boolean
}

export class MeroShareAuthError extends Error {
  constructor(public authResponse: MeroShareAuthResponse) {
    super(authResponse.message || 'MeroShare Authentication Error')
    this.name = 'MeroShareAuthError'
  }
}

interface TokenCacheEntry {
  token: string
  expiresAt: number
}

// Global cache to persist across component re-renders
const authCache = new Map<string, TokenCacheEntry>()

export class MeroShareLoginLockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MeroShareLoginLockedError'
  }
}

// Browser logins go straight to MeroShare, so the backend can't see them.
// For logged-in users we tell it about every login attempt so wrong-password
// attempts are counted per MeroShare account and the account is locked
// (no more login requests) once the limit is reached. Guest/local mode has
// no backend and is not tracked.

/** Ask the backend whether this account may log in. Throws if it is locked. */
async function assertLoginAllowed(
  clientId: string | number,
  username: string,
): Promise<void> {
  if (!getAccessToken()) return
  try {
    await apiClient.post('/accounts/login-guard', {
      clientId: String(clientId),
      username,
    })
  } catch (error: any) {
    if (error?.response?.status === 423) {
      throw new MeroShareLoginLockedError(
        error.response.data?.error?.message ??
          `Login is locked for ${username}. Unlock the account or change its password to continue.`,
      )
    }
    // Backend unreachable or any other error: don't block the login.
    console.warn('[Meroshare] login guard check failed, continuing', error)
  }
}

/** Tell the backend how the login attempt ended. Never throws. */
function reportLoginResult(
  clientId: string | number,
  username: string,
  outcome: 'success' | 'rejected',
): void {
  if (!getAccessToken()) return
  apiClient
    .post('/accounts/login-result', {
      clientId: String(clientId),
      username,
      outcome,
    })
    .then((res) => {
      // Refresh the accounts list so the "Login Locked" badge shows up. Only
      // on the transition to locked: refetching on every rejection would make
      // the accounts page re-test (and re-fail) its accounts in a loop.
      if (res.data?.data?.loginLocked) {
        void queryClient.invalidateQueries({ queryKey: ['accounts'] })
      }
    })
    .catch((e) => console.warn('[Meroshare] failed to report login result', e))
}

export class MeroShareBrowserClient {
  private readonly http: AxiosInstance
  private currentToken: string | null = null

  constructor() {
    this.http = axios.create({
      baseURL: MEROSHARE_BASE,
      timeout: REQUEST_TIMEOUT,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
      },
    })

    this.http.interceptors.response.use(
      (response) => response,
      (error) => {
        if (error.response?.data) {
          const resData = error.response.data
          if (typeof resData === 'string') {
            error.message = resData
          } else if (resData.message) {
            error.message = resData.message
          } else if (resData.error) {
            error.message = resData.error
          }
        }
        return Promise.reject(error)
      },
    )
  }

  async login(
    clientId: string | number,
    username: string,
    password?: string,
    force: boolean = false,
  ): Promise<string> {
    const cacheKey = `${clientId}:${username}`
    const cached = authCache.get(cacheKey)

    if (cached && cached.expiresAt > Date.now() && !force) {
      this.currentToken = cached.token
      return cached.token
    }

    if (!password) {
      throw new Error(
        `Authentication failed for ${username}: Password is required`,
      )
    }

    await assertLoginAllowed(clientId, username)

    let response
    try {
      response = await this.http.post<MeroShareAuthResponse>('/meroShare/auth/', {
        clientId: Number(clientId),
        username,
        password,
      })
    } catch (error: any) {
      // Only a credentials rejection counts; timeouts, network errors and
      // 5xx responses say nothing about the password.
      const status = error?.response?.status
      if (status === 400 || status === 401 || status === 403) {
        reportLoginResult(clientId, username, 'rejected')
      }
      throw error
    }

    // MeroShare accepted the credentials (even if the password is expired).
    reportLoginResult(clientId, username, 'success')

    const token = (
      response.headers['authorization'] as string | undefined
    )?.trim()
    if (!token) {
      throw new Error(
        `Authentication failed for ${username}: no token in response`,
      )
    }

    const authData = response.data
    if (authData.passwordExpired || authData.changePassword || authData.accountExpired || authData.dematExpired) {
      // Save token temporarily so `changePassword` can use it
      this.currentToken = token
      // Do not cache this token persistently as the account is locked/expired
      throw new MeroShareAuthError(authData)
    }

    authCache.set(cacheKey, {
      token,
      expiresAt: Date.now() + 5 * 60 * 1000,
    })
    this.currentToken = token

    return token
  }

  async changePassword(
    oldPassword: string,
    newPassword: string,
    confirmPassword: string,
  ): Promise<void> {
    if (!this.currentToken) {
      throw new Error('Authentication token required to change password')
    }
    await this.http.post(
      '/meroShare/changePassword/',
      {
        oldPassword,
        newPassword,
        confirmPassword,
      },
      {
        headers: { Authorization: this.currentToken },
      }
    )
  }

  private getToken(): string {
    if (!this.currentToken)
      throw new Error('MeroShareBrowserClient is not authenticated')
    return this.currentToken
  }

  async getOwnDetail(): Promise<MeroShareOwnDetail> {
    const response = await this.http.get<MeroShareOwnDetail>(
      '/meroShare/ownDetail/',
      {
        headers: { Authorization: this.getToken() },
      },
    )
    return response.data
  }

  async getClientBoidDetail(demat: string): Promise<MeroShareClientBoid> {
    const response = await this.http.get<MeroShareClientBoid>(
      `/meroShareView/myDetail/${demat}`,
      {
        headers: { Authorization: this.getToken() },
      },
    )
    return response.data
  }

  async getApplicableIpos(): Promise<MeroShareIpo[]> {
    const payload = {
      filterFieldParams: [
        { key: 'companyIssue.companyISIN.script', alias: 'Scrip' },
        { key: 'companyIssue.companyISIN.company.name', alias: 'Company Name' },
        {
          key: 'companyIssue.assignedToClient.name',
          value: '',
          alias: 'Issue Manager',
        },
      ],
      page: 1,
      size: 10,
      searchRoleViewConstants: 'VIEW_APPLICABLE_SHARE',
      filterDateParams: [
        { key: 'minIssueOpenDate', condition: '', alias: '', value: '' },
        { key: 'maxIssueCloseDate', condition: '', alias: '', value: '' },
      ],
    }

    const response = await this.http.post<MeroShareApplicableIssueResponse>(
      '/meroShare/companyShare/applicableIssue/',
      payload,
      { headers: { Authorization: this.getToken() } },
    )

    const ipos = response.data.object ?? []
    const candidates = ipos.filter(
      (ipo) =>
        ipo.shareTypeName === 'IPO' &&
        ipo.shareGroupName === 'Ordinary Shares' &&
        ipo.subGroup === 'For General Public',
    )

    const eligible: MeroShareIpo[] = []
    for (const ipo of candidates) {
      try {
        const detail = await this.getIpoDetail(ipo.companyShareId)
        if (
          typeof detail?.sharePerUnit === 'number' &&
          detail.sharePerUnit >= MUTUAL_FUND_SHARE_PER_UNIT_CUTOFF
        ) {
          eligible.push({
            ...ipo,
            sharePerUnit: detail.sharePerUnit,
            shareValue: detail.shareValue,
          })
        }
      } catch (err) {
        console.error(
          `Failed to fetch detail for ${ipo.companyShareId} while filtering applicable issues`,
        )
      }
    }
    return eligible
  }

  async getIpoDetail(companyShareId: number): Promise<any> {
    const response = await this.http.get(
      `/meroShare/active/${companyShareId}`,
      { headers: { Authorization: this.getToken() } },
    )
    return response.data
  }

  async getBankList(): Promise<MeroShareBankListItem[]> {
    const response = await this.http.get<MeroShareBankListItem[]>(
      '/meroShare/bank/',
      {
        headers: { Authorization: this.getToken() },
      },
    )
    return Array.isArray(response.data) ? response.data : []
  }

  async getBankCustomerCode(
    bankId: number,
  ): Promise<MeroShareBankCustomerCode> {
    const response = await this.http.get<
      MeroShareBankCustomerCode | MeroShareBankCustomerCode[]
    >(`/meroShare/bank/${bankId}/`, {
      headers: { Authorization: this.getToken() },
    })
    const data = (
      Array.isArray(response.data) ? response.data[0] : response.data
    ) as MeroShareBankCustomerCode | undefined
    if (!data) throw new Error('No bank customer code found')
    return data
  }

  async applyIpo(payload: ApplyIpoPayload): Promise<unknown> {
    const response = await this.http.post<unknown>(
      '/meroShare/applicantForm/share/apply/',
      payload,
      { headers: { Authorization: this.getToken() } },
    )
    return response.data
  }

  async getApplicationReport(): Promise<MeroShareApplicationListItem[]> {
    const payload = {
      filterFieldParams: [
        { key: 'companyShare.companyIssue.companyISIN.script', alias: 'Scrip' },
        {
          key: 'companyShare.companyIssue.companyISIN.company.name',
          alias: 'Company Name',
        },
      ],
      page: 1,
      size: 200,
      searchRoleViewConstants: 'VIEW_APPLICANT_FORM_COMPLETE',
      filterDateParams: [
        { key: 'appliedDate', condition: '', alias: '', value: '' },
        { key: 'appliedDate', condition: '', alias: '', value: '' },
      ],
    }

    const response = await this.http.post<MeroShareApplicationListResponse>(
      '/meroShare/applicantForm/active/search/',
      payload,
      { headers: { Authorization: this.getToken() } },
    )

    return response.data.object ?? []
  }

  async getApplicationDetail(
    applicantFormId: number,
  ): Promise<MeroShareApplicationDetail> {
    const response = await this.http.get<MeroShareApplicationDetail>(
      `/meroShare/applicantForm/report/detail/${applicantFormId}`,
      { headers: { Authorization: this.getToken() } },
    )
    return response.data
  }

  async getPortfolio(
    demat: string,
    clientCode: string,
  ): Promise<MeroSharePortfolioResponse> {
    const payload = {
      sortBy: 'script',
      demat: [demat],
      clientCode,
      page: 1,
      size: 200,
      sortAsc: true,
    }

    const response = await this.http.post<MeroSharePortfolioResponse>(
      '/meroShareView/myPortfolio/',
      payload,
      { headers: { Authorization: this.getToken() } },
    )
    return response.data
  }

  async getCapitals(): Promise<{ id: number; code: string; name: string }[]> {
    const response = await this.http.get<
      { id: number; code: string; name: string }[]
    >('/meroShare/capital/')
    return Array.isArray(response.data) ? response.data : []
  }
}
