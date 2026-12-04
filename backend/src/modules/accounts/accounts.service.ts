import { accountsRepo } from "./accounts.repo.js";
import { AppError } from "../../shared/middleware/errorHandler.js";
import { encrypt, decrypt } from "../../shared/utils/crypto.js";
import {
  MeroShareClient,
  MAX_FAILED_LOGIN_ATTEMPTS,
} from "../ipo/ipo.meroshare.client.js";
import type { SelectBrokerAccount } from "./accounts.schema.js";
import type { PaginationParams, PaginatedResult } from "../users/users.repo.js";

export interface CreateAccountInput {
  clientId: string;
  username: string;
  password: string;
  crn: string;
  pin: string;
  bankId?: number;
  autoApply?: boolean;
  autoReApply?: boolean;
  autoUpdatePassword?: boolean;
}

export interface UpdateAccountInput {
  clientId?: string;
  username?: string;
  password?: string;
  crn?: string;
  pin?: string;
  bankId?: number;
  isActive?: boolean;
  autoApply?: boolean;
  autoReApply?: boolean;
  autoUpdatePassword?: boolean;
}

/**
 * Account data with decrypted password/pin.
 * We are returning this to the frontend now because the app is local/personal
 * and the user needs to see/edit their credentials.
 */
export interface DecryptedAccount {
  id: string;
  userId: string;
  clientId: string;
  username: string;
  password: string;
  crn: string;
  pin: string;
  bankId: number | null;
  isActive: boolean;
  autoApply: boolean;
  autoReApply: boolean;
  autoUpdatePassword: boolean;
  name: string | null;
  demat: string | null;
  clientCode: string | null;
  failedLoginAttempts: number;
  loginLocked: boolean;
}

export function generateNextPassword(userName: string, currentPassword?: string): string {
  // Use first word of the user name, strip non-alpha, title case it
  let baseName = ((userName || '').split(' ')[0] ?? '').replace(/[^a-zA-Z]/g, '');
  if (!baseName) baseName = 'User';
  baseName = baseName.charAt(0).toUpperCase() + baseName.slice(1).toLowerCase();
  
  // Ensure at least 3 lowercase characters to meet MeroShare policy
  const lowercaseCount = (baseName.match(/[a-z]/g) || []).length;
  if (lowercaseCount < 3) {
    baseName += "pass"; 
  }

  // Ensure total length with "@001" (4 chars) does not exceed 15 chars (max 11 for baseName)
  if (baseName.length > 11) {
    baseName = baseName.substring(0, 11);
  }
  
  const pattern = new RegExp(`^${baseName}@(\\d{3})$`);
  const match = currentPassword?.match(pattern);
  
  if (match && match[1]) {
    const num = parseInt(match[1], 10);
    if (num >= 1 && num < 10) {
      const nextNum = (num + 1).toString().padStart(3, '0');
      return `${baseName}@${nextNum}`;
    }
  }
  
  return `${baseName}@001`;
}

function toDecrypted(account: SelectBrokerAccount): DecryptedAccount {
  return {
    id: account.id,
    userId: account.userId,
    clientId: account.clientId,
    username: account.username,
    password: decrypt(account.passwordEncrypted),
    crn: account.crn,
    pin: decrypt(account.pinEncrypted),
    bankId: account.bankId,
    isActive: account.isActive,
    autoApply: account.autoApply,
    autoReApply: account.autoReApply,
    autoUpdatePassword: account.autoUpdatePassword,
    name: account.name,
    demat: account.demat,
    clientCode: account.clientCode,
    failedLoginAttempts: account.failedLoginAttempts,
    loginLocked: account.loginLocked,
  };
}

export const accountsService = {
  /**
   * List a user's own accounts (paginated).
   */
  async listOwnAccounts(
    userId: string,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<DecryptedAccount>> {
    const result = await accountsRepo.findAllByUserId(userId, pagination);
    return {
      ...result,
      data: result.data.map(toDecrypted),
    };
  },

  /**
   * Get a single account — enforces ownership.
   */
  async getOwnAccount(
    userId: string,
    accountId: string,
  ): Promise<DecryptedAccount> {
    const account = await accountsRepo.findById(accountId);
    if (!account) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Broker account not found");
    }
    if (account.userId !== userId) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "You do not have access to this account",
      );
    }
    return toDecrypted(account);
  },

  /**
   * Add a new broker account for the user.
   */
  async createAccount(
    userId: string,
    input: CreateAccountInput,
  ): Promise<DecryptedAccount> {
    const existing = await accountsRepo.findDuplicate(userId, input.clientId, input.username);
    if (existing) {
      throw new AppError(400, "DUPLICATE_ACCOUNT", "This account is already added.");
    }

    // Verify credentials with MeroShare before saving
    const client = new MeroShareClient();
    let token = "";
    try {
      token = await client.authenticate({
        id: "",
        userId: "",
        clientId: input.clientId,
        username: input.username,
        password: input.password,
        crn: input.crn,
        pin: input.pin,
        isActive: true,
        autoApply: true,
        autoReApply: true,
        autoUpdatePassword: input.autoUpdatePassword ?? true,
        name: null,
        demat: null,
        clientCode: null,
        failedLoginAttempts: 0,
        loginLocked: false,
        bankId: null,
      });
    } catch (error: any) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        error.message || "MeroShare authentication failed. Please check your credentials.",
      );
    }

    let name: string | null = null;
    let demat: string | null = null;
    let clientCode: string | null = null;
    try {
      const ownDetail = await client.getOwnDetail(token);
      name = ownDetail.name || null;
      demat = ownDetail.demat || null;
      clientCode = ownDetail.clientCode || null;
    } catch {
      // ignore
    }

    const account = await accountsRepo.create({
      userId,
      clientId: input.clientId,
      username: input.username,
      name,
      demat,
      clientCode,
      passwordEncrypted: encrypt(input.password),
      crn: input.crn,
      pinEncrypted: encrypt(input.pin),
      bankId: input.bankId ?? null,
      isActive: true,
      autoApply: input.autoApply ?? true,
      autoReApply: input.autoReApply ?? true,
      autoUpdatePassword: input.autoUpdatePassword ?? false,
    });
    return toDecrypted(account);
  },

  /**
   * Update a broker account — enforces ownership.
   */
  async updateAccount(
    userId: string,
    accountId: string,
    input: UpdateAccountInput,
  ): Promise<DecryptedAccount> {
    const account = await accountsRepo.findById(accountId);
    if (!account) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Broker account not found");
    }
    if (account.userId !== userId) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "You do not have access to this account",
      );
    }

    const updatedClientId = input.clientId ?? account.clientId;
    const updatedUsername = input.username ?? account.username;

    if (updatedClientId !== account.clientId || updatedUsername !== account.username) {
      const existing = await accountsRepo.findDuplicate(userId, updatedClientId, updatedUsername);
      if (existing) {
        throw new AppError(400, "DUPLICATE_ACCOUNT", "Another account with these credentials already exists.");
      }
    }

    const updatedPassword =
      input.password ?? decrypt(account.passwordEncrypted);

    let updatedName = account.name;
    let updatedDemat = account.demat;
    let updatedClientCode = account.clientCode;

    // If login credentials changed, verify them with MeroShare
    if (input.clientId || input.username || input.password) {
      const client = new MeroShareClient();
      let token = "";
      try {
        token = await client.authenticate({
          id: account.id,
          userId: account.userId,
          clientId: updatedClientId,
          username: updatedUsername,
          password: updatedPassword,
          crn: account.crn,
          pin: decrypt(account.pinEncrypted),
          isActive: account.isActive,
          autoApply: account.autoApply,
          autoReApply: account.autoReApply,
          autoUpdatePassword: account.autoUpdatePassword,
          name: account.name,
          demat: account.demat,
          clientCode: account.clientCode,
          failedLoginAttempts: account.failedLoginAttempts,
          loginLocked: account.loginLocked,
          bankId: account.bankId,
        }, true, !!input.password);
      } catch (error: any) {
        throw new AppError(
          400,
          "VALIDATION_ERROR",
          error.message || "MeroShare authentication failed with updated credentials.",
        );
      }

      try {
        const ownDetail = await client.getOwnDetail(token);
        updatedName = ownDetail.name || account.name;
        updatedDemat = ownDetail.demat || account.demat;
        updatedClientCode = ownDetail.clientCode || account.clientCode;
      } catch {
        // ignore
      }
    }

    const updateData: Parameters<typeof accountsRepo.update>[1] = {
      ...(input.clientId && { clientId: input.clientId }),
      ...(input.username && { username: input.username }),
      ...(input.crn && { crn: input.crn }),
      ...(input.password && { passwordEncrypted: encrypt(input.password) }),
      ...(input.pin && { pinEncrypted: encrypt(input.pin) }),
      ...(input.bankId !== undefined && { bankId: input.bankId }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
      ...(input.autoApply !== undefined && { autoApply: input.autoApply }),
      ...(input.autoReApply !== undefined && { autoReApply: input.autoReApply }),
      name: updatedName,
      demat: updatedDemat,
      clientCode: updatedClientCode,
      // A new password starts a fresh attempt count and lifts the lock.
      ...(input.password && { failedLoginAttempts: 0, loginLocked: false }),
    };

    const updated = await accountsRepo.update(accountId, updateData);
    if (!updated) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Broker account not found");
    }
    return toDecrypted(updated);
  },

  /**
   * Manually unlock an account (e.g. after unlocking it on MeroShare itself)
   * and reset its failed-attempt counter — enforces ownership.
   */
  async unlockAccount(
    userId: string,
    accountId: string,
  ): Promise<DecryptedAccount> {
    await this.getOwnAccount(userId, accountId);
    await accountsRepo.update(accountId, {
      failedLoginAttempts: 0,
      loginLocked: false,
    });
    return this.getOwnAccount(userId, accountId);
  },

  /**
   * Browser-side MeroShare logins: called before the browser sends a login
   * request. Throws 423 if the account is locked. Accounts we don't know yet
   * (e.g. being added) are not tracked and always allowed.
   */
  async checkLoginAllowed(
    userId: string,
    clientId: string,
    username: string,
  ): Promise<void> {
    const account = await accountsRepo.findDuplicate(userId, clientId, username);
    if (account?.loginLocked) {
      throw new AppError(
        423,
        "LOGIN_LOCKED",
        `Login is locked for ${username} after ${MAX_FAILED_LOGIN_ATTEMPTS} failed attempts. Unlock the account or change its password to continue.`,
      );
    }
  },

  /**
   * Browser-side MeroShare logins: called after the browser's login attempt.
   * "rejected" = MeroShare refused the credentials (counts toward the lock);
   * "success" = login worked (clears the counter).
   */
  async recordLoginResult(
    userId: string,
    clientId: string,
    username: string,
    outcome: "success" | "rejected",
  ): Promise<{ failedLoginAttempts: number; loginLocked: boolean }> {
    const account = await accountsRepo.findDuplicate(userId, clientId, username);
    if (!account) return { failedLoginAttempts: 0, loginLocked: false };
    if (outcome === "success") {
      await accountsRepo.resetFailedLogins(account.id);
      return { failedLoginAttempts: 0, loginLocked: false };
    }
    if (account.loginLocked) {
      return {
        failedLoginAttempts: account.failedLoginAttempts,
        loginLocked: true,
      };
    }
    const updated = await accountsRepo.recordFailedLogin(
      account.id,
      MAX_FAILED_LOGIN_ATTEMPTS,
    );
    return {
      failedLoginAttempts: updated?.failedLoginAttempts ?? 0,
      loginLocked: updated?.loginLocked ?? false,
    };
  },

  /**
   * Delete a broker account — enforces ownership.
   */
  async deleteAccount(userId: string, accountId: string): Promise<void> {
    const account = await accountsRepo.findById(accountId);
    if (!account) {
      throw new AppError(404, "ACCOUNT_NOT_FOUND", "Broker account not found");
    }
    if (account.userId !== userId) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "You do not have access to this account",
      );
    }
    await accountsRepo.delete(accountId);
  },

  /**
   * ADMIN: List accounts for any user (read-only).
   */
  async listUserAccounts(
    userId: string,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<DecryptedAccount>> {
    const result = await accountsRepo.findAllByUserId(userId, pagination);
    return {
      ...result,
      data: result.data.map(toDecrypted),
    };
  },

  /**
   * INTERNAL: Get decrypted accounts for a user — used only by IPO service.
   * Never expose this in a controller response.
   */
  async getDecryptedAccountsForUser(
    userId: string,
  ): Promise<DecryptedAccount[]> {
    const accounts = await accountsRepo.findActiveByUserId(userId);
    return accounts.map(toDecrypted);
  },

  /**
   * INTERNAL: Get all active decrypted accounts for all users — used only by automation service.
   * Never expose this in a controller response.
   */
  async getAllActiveDecryptedAccounts(): Promise<DecryptedAccount[]> {
    const accounts = await accountsRepo.findAllActive();
    return accounts.map(toDecrypted);
  },

  /**
   * Fetch bank list directly from MeroShare (stateless, used for Add Account wizard step 2)
   */
  async fetchMeroshareBanks(clientId: string, username: string, password: string) {
    const client = new MeroShareClient();
    try {
      const token = await client.authenticate({
        id: "",
        userId: "",
        clientId,
        username,
        password,
        crn: "",
        pin: "",
        isActive: true,
        autoApply: true,
        autoReApply: true,
        autoUpdatePassword: true,
        name: null,
        demat: null,
        clientCode: null,
        failedLoginAttempts: 0,
        loginLocked: false,
        bankId: null,
      });
      const banks = await client.getBankList(token);
      return banks;
    } catch (error: any) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        error.message || "MeroShare authentication failed.",
      );
    }
  },

  /**
   * Fetch bank list for an existing account
   */
  async fetchBanksForAccount(userId: string, accountId: string) {
    const account = await this.getOwnAccount(userId, accountId);
    const client = new MeroShareClient();
    try {
      const token = await client.authenticate(account);
      const banks = await client.getBankList(token);
      return banks;
    } catch (error: any) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        error.message || "Failed to fetch banks for account.",
      );
    }
  },
};
