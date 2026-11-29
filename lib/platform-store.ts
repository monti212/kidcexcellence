import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import { getStore } from "@netlify/blobs";
import { PROVIDER_CATEGORY_OPTIONS, type Conversation, type Message, type Provider } from "@/lib/mock-data";
import {
  allProvidersFromStore,
  getCategoryLabel,
  type ApprovedVerification,
  type PendingVerification,
} from "@/lib/platform-service";
import {
  VERIFICATION_FEE,
  missingVerificationDocuments,
  missingVerificationProfileFields,
} from "@/lib/verification-requirements";
import {
  categorySupportsVettingPackages,
  getVettingPackage,
} from "@/lib/vetting-packages";
import {
  createFileBackend,
  readDocument,
  resolveBlobStoreNames,
  updateDocument,
  type DocumentOptions,
} from "@/lib/store-engine";
import {
  databaseConfigured,
  readDatabaseStore,
  updateDatabasePlatformAnalytics,
  updateDatabaseProviderAnalytics,
  updateDatabaseStore,
  type AnalyticsTransaction,
} from "@/lib/store-postgres";

export type UserRole = "parent" | "provider" | "admin";
export const SESSION_COOKIE_NAME = "kidcellence_session";
const SESSION_TOKEN_VERSION = "v2";
const BUILT_IN_ADMIN_EMAILS = [
  "monti@uhuruai.co",
  "gaone@uhuruai.co",
  "katlotarniah@gmail.com",
  "kidcellencebw@gmail.com",
];
export const FREE_FULL_ACCESS_MONTHS = 1;
const LEGACY_DEMO_APPROVED_VERIFICATION_IDS = new Set(["a1", "a2", "a3", "a4", "a5"]);

export interface PlatformUser {
  id: string;
  role: UserRole;
  /**
   * Every role this account holds. `role` above is the currently active one.
   * Backfilled from `role` by normalizeStore for accounts created before
   * account-type switching existed.
   */
  roles?: UserRole[];
  name: string;
  email: string;
  phone?: string;
  location?: string;
  category?: string;
  passwordHash: string;
  emailVerifiedAt?: string;
  createdAt: string;
  lastLoginAt?: string;
}

export interface PublicPlatformUser {
  id: string;
  role: UserRole;
  roles: UserRole[];
  name: string;
  email: string;
  phone?: string;
  location?: string;
  category?: string;
  emailVerifiedAt?: string;
  createdAt: string;
  lastLoginAt?: string;
}

export interface PlatformSession {
  token: string;
  userId: string;
  role: UserRole;
  createdAt: string;
  expiresAt: string;
}

interface SignedSessionPayload {
  user: PublicPlatformUser;
  passwordHash?: string;
  session: Omit<PlatformSession, "token">;
}

export interface AccountTokenRecord {
  token: string;
  userId: string;
  type: "email-verification" | "password-reset";
  createdAt: string;
  expiresAt: string;
  usedAt?: string;
}

export interface ChildProfile {
  id: string;
  name: string;
  dob: string;
  specialNeeds: string;
}

export interface ParentProfileRecord {
  userId: string;
  fullName: string;
  dateOfBirth: string;
  nationality: string;
  location: string;
  phone: string;
  bio: string;
  children: ChildProfile[];
  savedAt: string;
}

export interface ProviderProfileRecord {
  userId: string;
  displayName: string;
  category: string;
  location: string;
  bio: string;
  phone: string;
  whatsapp: string;
  services: string[];
  experience: string;
  availability: string;
  price: string;
  priceUnit: "monthly" | "per day" | "per hour" | "termly";
  age?: string;
  stayArrangement?: "stay-in" | "stay-out";
  hasChildren?: "yes" | "no";
  workStartDate?: string;
  willingToRelocate?: boolean;
  childrenCount?: string;
  workExperienceSummary?: string;
  yearsExperience?: string;
  references?: string;
  nextOfKinName?: string;
  nextOfKinPhone?: string;
  nextOfKinRelationship?: string;
  ownerFullName?: string;
  tradingHours?: string;
  numberPlate?: string;
  prdp?: string;
  mission?: string;
  vision?: string;
  values?: string;
  medicalAids?: string;
  liveIn: boolean;
  published: boolean;
  verificationStatus: "not_submitted" | "pending" | "approved" | "rejected";
  verificationPaymentStatus: "unpaid" | "paid";
  verificationFeeAmount?: number;
  verificationFeeCurrency?: string;
  verificationFeePaidAt?: string;
  verificationPaymentReference?: string;
  verificationPackageId?: string;
  verificationPackageName?: string;
  feeRows: Array<{
    grade: string;
    termly: string;
    annually: string;
  }>;
  savedAt: string;
}

export interface PlatformUploadRecord {
  id: string;
  userId: string;
  type: "document" | "gallery" | "profile-image" | "cover-image";
  documentKey?: string;
  label: string;
  fileName: string;
  contentType: string;
  size: number;
  path: string;
  createdAt: string;
}

export interface ProviderAnalyticsDay {
  date: string;
  profileViews: number;
  enquiries: number;
  messagesReceived: number;
}

export interface ProviderAnalyticsRecord {
  userId: string;
  profileViews: number;
  enquiries: number;
  messagesReceived: number;
  lastViewedAt?: string;
  lastEnquiryAt?: string;
  lastMessageAt?: string;
  daily: ProviderAnalyticsDay[];
}

export interface ProviderAnalyticsSummary {
  profileViews: number;
  enquiries: number;
  messagesReceived: number;
  engagement: number;
  todayViews: number;
  last7DaysViews: number;
  last28DaysViews: number;
  previous28DaysViews: number;
  lastViewedAt?: string;
  lastEnquiryAt?: string;
  lastMessageAt?: string;
  daily: ProviderAnalyticsDay[];
}

export interface PlatformAnalyticsDay {
  date: string;
  pageViews: number;
  visitorIds: string[];
}

export interface PlatformAnalyticsRecord {
  pageViews: number;
  visitorIds: string[];
  lastVisitedAt?: string;
  daily: PlatformAnalyticsDay[];
  pages: Record<
    string,
    {
      path: string;
      pageViews: number;
      lastVisitedAt?: string;
    }
  >;
}

export interface PlatformAnalyticsSummary {
  totalPageViews: number;
  totalVisitors: number;
  todayPageViews: number;
  todayVisitors: number;
  last7DaysPageViews: number;
  last7DaysVisitors: number;
  last28DaysPageViews: number;
  last28DaysVisitors: number;
  previous28DaysPageViews: number;
  lastVisitedAt?: string;
  daily: Array<{
    date: string;
    pageViews: number;
    visitors: number;
  }>;
  topPages: Array<{
    path: string;
    pageViews: number;
    lastVisitedAt?: string;
  }>;
}

export interface StoredConversation extends Conversation {
  parentUserId: string;
  parentName: string;
  providerId: string;
  providerUserId?: string;
  providerName: string;
  unreadForParent?: number;
  unreadForProvider?: number;
}

export interface PlatformStore {
  users: PlatformUser[];
  sessions: PlatformSession[];
  revokedSessionTokens: string[];
  /**
   * Accounts an admin has removed. Session cookies are self-contained, so a
   * removed user's cookie would otherwise rehydrate them into the store.
   */
  removedUserIds: string[];
  accountTokens: AccountTokenRecord[];
  parentProfiles: Record<string, ParentProfileRecord>;
  providerProfiles: Record<string, ProviderProfileRecord>;
  providerAnalytics: Record<string, ProviderAnalyticsRecord>;
  platformAnalytics: PlatformAnalyticsRecord;
  uploads: PlatformUploadRecord[];
  conversations: StoredConversation[];
  verifications: {
    pendingProviders: PendingVerification[];
    approvedProviders: ApprovedVerification[];
    rejectedCount: number;
  };
}

export interface FullAccessEntitlement {
  status: "active" | "expired";
  name: string;
  startedAt: string;
  expiresAt: string;
  daysRemaining: number;
  includes: string[];
}

export interface EffectiveVerificationPayment {
  status: "unpaid" | "paid";
  amount?: number;
  currency?: string;
  paidAt?: string;
  reference?: string;
  packageId?: string;
  packageName?: string;
  coveredByFreeAccess?: boolean;
}

const runtimeDataRoot =
  process.env.PLATFORM_DATA_DIR ??
  (process.env.NODE_ENV === "production"
    ? path.join(tmpdir(), "kidcexcellence")
    : path.join(/*turbopackIgnore: true*/ process.cwd(), "data"));
const storePath =
  process.env.PLATFORM_STORE_PATH ?? path.join(runtimeDataRoot, "platform-store.json");
// Analytics live in their own document so page-view traffic never contends
// with accounts, messages or payments.
const analyticsPath = path.join(path.dirname(storePath), "platform-analytics.json");
export const uploadRootPath =
  process.env.PLATFORM_UPLOADS_DIR ?? path.join(runtimeDataRoot, "uploads");
const scrypt = promisify(scryptCallback);
const UPLOAD_BLOB_PREFIX = "uploads/";
const BLOB_PATH_PREFIX = "blob:";
/**
 * "postgres": Netlify Database (or PLATFORM_DATABASE_URL), with transactions.
 * "filesystem": a local JSON file, for development and tests only.
 *
 * Netlify Blobs is no longer a platform-store driver: on live Netlify it lost
 * acknowledged writes under concurrency (docs/persistence-architecture.md).
 * Blobs still hold uploaded files, which are written once under unique keys.
 */
type PlatformStorageDriver = "postgres" | "filesystem";

/**
 * Whether Netlify Blobs is actually usable in this process.
 *
 * `@netlify/blobs` resolves its credentials from `globalThis.netlifyBlobsContext`
 * or `NETLIFY_BLOBS_CONTEXT` and throws `MissingBlobsEnvironmentError` from
 * `getStore()` when neither is present. Reading the same signal here means the
 * driver follows what the runtime can really do, rather than depending on
 * `PLATFORM_STORAGE_DRIVER` surviving into the function environment.
 */
function netlifyBlobsAvailable() {
  return Boolean(
    (globalThis as { netlifyBlobsContext?: unknown }).netlifyBlobsContext ||
      process.env.NETLIFY_BLOBS_CONTEXT ||
      process.env.NETLIFY === "true"
  );
}

/**
 * True when the filesystem store would land somewhere that does not survive a
 * cold start. `runtimeDataRoot` only falls back to the OS temp directory in
 * production when neither `PLATFORM_STORE_PATH` nor `PLATFORM_DATA_DIR` is set,
 * so an explicitly configured path (a mounted volume, or the test harness) is
 * never treated as ephemeral.
 */
function ephemeralFilesystemStore() {
  return (
    process.env.NODE_ENV === "production" &&
    !process.env.PLATFORM_STORE_PATH &&
    !process.env.PLATFORM_DATA_DIR
  );
}

export function platformStorageDriver(): PlatformStorageDriver {
  if (databaseConfigured()) return "postgres";

  // On Netlify the filesystem does not survive a cold start, so the database is
  // the only acceptable store. Without one, the postgres driver fails closed
  // (503) instead of silently accepting writes into storage that disappears.
  if (netlifyBlobsAvailable()) return "postgres";

  const configuredDriver = process.env.PLATFORM_STORAGE_DRIVER?.trim().toLowerCase();
  if (configuredDriver === "postgres") return "postgres";
  return "filesystem";
}

function storeUsesPostgres() {
  return platformStorageDriver() === "postgres";
}

/**
 * Fails fast when the only storage available is ephemeral. Accepting writes
 * into a directory that disappears is worse than refusing them: signups look
 * successful, sessions keep working through cookie rehydration, and the data is
 * gone by the next request.
 */
function assertDurableStorage(driver: PlatformStorageDriver) {
  if (driver !== "filesystem") return;
  if (!ephemeralFilesystemStore()) return;
  if (process.env.PLATFORM_ALLOW_EPHEMERAL_STORE === "true") return;
  if (process.env.PLATFORM_ALLOW_NETLIFY_FILESYSTEM_STORAGE === "true") return;

  throw new Error(
    "Refusing to use ephemeral storage in production: the platform store would " +
      `be written to ${storePath}, which does not survive a cold start. Configure ` +
      "Netlify Database (or PLATFORM_DATABASE_URL), or point " +
      "PLATFORM_STORE_PATH at a durable volume. Set " +
      "PLATFORM_ALLOW_EPHEMERAL_STORE=true only for throwaway local runs."
  );
}

/** Uploaded files go to Netlify Blobs on Netlify and to disk elsewhere. */
function uploadsUseBlobs() {
  return netlifyBlobsAvailable();
}

function uploadBlobStore() {
  return getStore(resolveBlobStoreNames(process.env).uploads);
}

function createInitialStore(): PlatformStore {
  return {
    users: [],
    sessions: [],
    revokedSessionTokens: [],
    removedUserIds: [],
    accountTokens: [],
    parentProfiles: {},
    providerProfiles: {},
    providerAnalytics: {},
    platformAnalytics: {
      pageViews: 0,
      visitorIds: [],
      daily: [],
      pages: {},
    },
    uploads: [],
    conversations: [],
    verifications: {
      pendingProviders: [],
      approvedProviders: [],
      rejectedCount: 0,
    },
  };
}

function addCalendarMonths(value: string, months: number) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const originalDay = date.getDate();
  const expiresAt = new Date(date);
  expiresAt.setMonth(expiresAt.getMonth() + months);

  if (expiresAt.getDate() !== originalDay) {
    expiresAt.setDate(0);
  }

  return expiresAt;
}

export function fullAccessEntitlementForUser(
  user: Pick<PlatformUser, "createdAt"> | Pick<PublicPlatformUser, "createdAt">,
  now = new Date()
): FullAccessEntitlement {
  const fallbackStart = new Date().toISOString();
  const startedAt = user.createdAt || fallbackStart;
  const expiresAt = addCalendarMonths(startedAt, FREE_FULL_ACCESS_MONTHS) ?? new Date(startedAt);
  const millisecondsRemaining = expiresAt.getTime() - now.getTime();

  return {
    status: millisecondsRemaining > 0 ? "active" : "expired",
    name: "Free full access month",
    startedAt,
    expiresAt: expiresAt.toISOString(),
    daysRemaining: Math.max(0, Math.ceil(millisecondsRemaining / (24 * 60 * 60 * 1000))),
    includes: [
      "Parent discovery, comparison, enquiries, and messaging",
      "Provider listing, publishing, analytics, documents, and gallery tools",
      "Provider verification submission without checkout during the free month",
    ],
  };
}

export function userHasFreeFullAccess(
  user: Pick<PlatformUser, "createdAt"> | Pick<PublicPlatformUser, "createdAt">,
  now = new Date()
) {
  return fullAccessEntitlementForUser(user, now).status === "active";
}

export function effectiveVerificationPayment(
  profile: Pick<
    ProviderProfileRecord,
    | "verificationPaymentStatus"
    | "verificationFeeAmount"
    | "verificationFeeCurrency"
    | "verificationFeePaidAt"
    | "verificationPaymentReference"
    | "verificationPackageId"
    | "verificationPackageName"
  > | null | undefined,
  user: Pick<PlatformUser, "id" | "createdAt"> | Pick<PublicPlatformUser, "id" | "createdAt">,
  packageId?: string
): EffectiveVerificationPayment {
  if (profile?.verificationPaymentStatus === "paid") {
    return {
      status: "paid",
      amount: profile.verificationFeeAmount,
      currency: profile.verificationFeeCurrency,
      paidAt: profile.verificationFeePaidAt,
      reference: profile.verificationPaymentReference,
      packageId: profile.verificationPackageId,
      packageName: profile.verificationPackageName,
    };
  }

  if (userHasFreeFullAccess(user)) {
    const selectedPackage = packageId ? getVettingPackage(packageId) : null;
    return {
      status: "paid",
      amount: 0,
      currency: "BWP",
      paidAt: user.createdAt,
      reference: `free-month-${user.id}`,
      packageId: selectedPackage?.id ?? profile?.verificationPackageId,
      packageName: selectedPackage?.name ?? profile?.verificationPackageName ?? "Free full access month",
      coveredByFreeAccess: true,
    };
  }

  return {
    status: "unpaid",
    amount: profile?.verificationFeeAmount,
    currency: profile?.verificationFeeCurrency,
    paidAt: profile?.verificationFeePaidAt,
    reference: profile?.verificationPaymentReference,
    packageId: profile?.verificationPackageId,
    packageName: profile?.verificationPackageName,
  };
}

function dateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function normalizeProviderAnalyticsDay(day: Partial<ProviderAnalyticsDay>): ProviderAnalyticsDay | null {
  if (!day.date) return null;
  return {
    date: day.date,
    profileViews: Number(day.profileViews) || 0,
    enquiries: Number(day.enquiries) || 0,
    messagesReceived: Number(day.messagesReceived) || 0,
  };
}

function normalizeProviderAnalyticsRecord(
  userId: string,
  analytics?: Partial<ProviderAnalyticsRecord>
): ProviderAnalyticsRecord {
  return {
    userId,
    profileViews: Number(analytics?.profileViews) || 0,
    enquiries: Number(analytics?.enquiries) || 0,
    messagesReceived: Number(analytics?.messagesReceived) || 0,
    lastViewedAt: analytics?.lastViewedAt,
    lastEnquiryAt: analytics?.lastEnquiryAt,
    lastMessageAt: analytics?.lastMessageAt,
    daily: (analytics?.daily ?? [])
      .map(normalizeProviderAnalyticsDay)
      .filter((day): day is ProviderAnalyticsDay => Boolean(day))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-90),
  };
}

function normalizePlatformAnalyticsDay(day: Partial<PlatformAnalyticsDay>): PlatformAnalyticsDay | null {
  if (!day.date) return null;
  return {
    date: day.date,
    pageViews: Number(day.pageViews) || 0,
    visitorIds: [...new Set((day.visitorIds ?? []).filter(Boolean).map(String))],
  };
}

function normalizePlatformAnalyticsRecord(
  analytics?: Partial<PlatformAnalyticsRecord>
): PlatformAnalyticsRecord {
  const pages: PlatformAnalyticsRecord["pages"] = {};
  Object.entries(analytics?.pages ?? {}).forEach(([pathKey, page]) => {
    const pathValue = page?.path || pathKey;
    if (!pathValue) return;
    pages[pathValue] = {
      path: pathValue,
      pageViews: Number(page?.pageViews) || 0,
      lastVisitedAt: page?.lastVisitedAt,
    };
  });

  return {
    pageViews: Number(analytics?.pageViews) || 0,
    visitorIds: [...new Set((analytics?.visitorIds ?? []).filter(Boolean).map(String))],
    lastVisitedAt: analytics?.lastVisitedAt,
    daily: (analytics?.daily ?? [])
      .map(normalizePlatformAnalyticsDay)
      .filter((day): day is PlatformAnalyticsDay => Boolean(day))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-90),
    pages,
  };
}

function normalizeStore(store: Partial<PlatformStore>): PlatformStore {
  const initial = createInitialStore();
  const users = (store.users ?? initial.users).map((user) => ({
    ...user,
    roles: accountRoles(user),
  }));
  const providerProfiles: Record<string, ProviderProfileRecord> = Object.fromEntries(
    Object.entries(store.providerProfiles ?? {}).map(([userId, profile]) => [
      userId,
      {
        ...profile,
        userId,
        displayName: profile.displayName ?? "",
        category: profile.category ?? "schools",
        location: profile.location ?? "",
        bio: profile.bio ?? "",
        phone: profile.phone ?? "",
        whatsapp: profile.whatsapp ?? "",
        services: profile.services?.length
          ? profile.services
          : [getCategoryLabel(profile.category ?? "schools")],
        experience: profile.experience ?? "",
        availability: profile.availability ?? "",
        price: profile.price ?? "",
        priceUnit: profile.priceUnit ?? "termly",
        age: profile.age ?? "",
        stayArrangement: profile.stayArrangement ?? "stay-out",
        workStartDate: profile.workStartDate ?? "",
        willingToRelocate: profile.willingToRelocate ?? false,
        childrenCount: profile.childrenCount ?? "",
        workExperienceSummary: profile.workExperienceSummary ?? "",
        yearsExperience: profile.yearsExperience ?? "",
        references: profile.references ?? "",
        nextOfKinName: profile.nextOfKinName ?? "",
        nextOfKinPhone: profile.nextOfKinPhone ?? "",
        nextOfKinRelationship: profile.nextOfKinRelationship ?? "",
        mission: profile.mission ?? "",
        vision: profile.vision ?? "",
        values: profile.values ?? "",
        medicalAids: profile.medicalAids ?? "",
        liveIn: profile.liveIn ?? false,
        published: profile.published ?? true,
        verificationStatus: profile.verificationStatus ?? "not_submitted",
        verificationPaymentStatus: profile.verificationPaymentStatus ?? "unpaid",
        verificationFeeAmount: profile.verificationFeeAmount,
        verificationFeeCurrency: profile.verificationFeeCurrency,
        verificationFeePaidAt: profile.verificationFeePaidAt,
        verificationPaymentReference: profile.verificationPaymentReference,
        verificationPackageId: profile.verificationPackageId,
        verificationPackageName: profile.verificationPackageName,
        feeRows: profile.feeRows ?? [],
        savedAt:
          profile.savedAt ??
          users.find((user) => user.id === userId)?.createdAt ??
          new Date().toISOString(),
      },
    ])
  ) as Record<string, ProviderProfileRecord>;
  users.forEach((user) => {
    if (accountRoles(user).includes("provider") && !providerProfiles[user.id]) {
      providerProfiles[user.id] = createStarterProviderProfile(
        user,
        user.createdAt || new Date().toISOString()
      );
    }
  });
  return {
    users,
    sessions: store.sessions ?? initial.sessions,
    revokedSessionTokens: store.revokedSessionTokens ?? initial.revokedSessionTokens,
    removedUserIds: store.removedUserIds ?? initial.removedUserIds,
    accountTokens: store.accountTokens ?? initial.accountTokens,
    parentProfiles: Object.fromEntries(
      Object.entries(store.parentProfiles ?? {}).map(([userId, profile]) => [
        userId,
        {
          ...profile,
          userId,
          fullName: profile.fullName ?? "",
          dateOfBirth: profile.dateOfBirth ?? "",
          nationality: profile.nationality ?? "",
          location: profile.location ?? "",
          phone: profile.phone ?? "",
          bio: profile.bio ?? "",
          children: profile.children ?? [],
        },
      ])
    ),
    providerProfiles,
    providerAnalytics: Object.fromEntries(
      Object.entries(store.providerAnalytics ?? {}).map(([userId, analytics]) => [
        userId,
        normalizeProviderAnalyticsRecord(userId, analytics),
      ])
    ),
    platformAnalytics: normalizePlatformAnalyticsRecord(store.platformAnalytics),
    uploads: store.uploads ?? initial.uploads,
    conversations: (store.conversations ?? []).filter(
      (conversation): conversation is StoredConversation =>
        typeof (conversation as StoredConversation).parentUserId === "string" &&
        typeof (conversation as StoredConversation).providerId === "string"
    ),
    verifications: {
      pendingProviders:
        (store.verifications?.pendingProviders ?? initial.verifications.pendingProviders).filter(
          (pending) => Boolean(pending.userId)
        ),
      approvedProviders:
        (store.verifications?.approvedProviders ?? initial.verifications.approvedProviders).filter(
          (approved) => approved.userId || !LEGACY_DEMO_APPROVED_VERIFICATION_IDS.has(approved.id)
        ),
      rejectedCount: store.verifications?.rejectedCount ?? initial.verifications.rejectedCount,
    },
  };
}

interface AnalyticsDocument {
  platformAnalytics: PlatformAnalyticsRecord;
  providerAnalytics: Record<string, ProviderAnalyticsRecord>;
  /** When this document was seeded from the analytics held in the main store. */
  migratedFromMainStoreAt: string;
}

function normalizeAnalyticsDocument(raw: unknown): AnalyticsDocument {
  const document = raw as Partial<AnalyticsDocument>;
  return {
    platformAnalytics: normalizePlatformAnalyticsRecord(document.platformAnalytics),
    providerAnalytics: Object.fromEntries(
      Object.entries(document.providerAnalytics ?? {}).map(([userId, analytics]) => [
        userId,
        normalizeProviderAnalyticsRecord(userId, analytics),
      ])
    ),
    migratedFromMainStoreAt: document.migratedFromMainStoreAt ?? "",
  };
}

// ---------------------------------------------------------------------------
// Storage drivers. Postgres in every deployed environment; the JSON file
// documents below are for local development and the filesystem test suites.
// ---------------------------------------------------------------------------

function normalizeStoredStore(raw: unknown) {
  return normalizeStore(raw as Partial<PlatformStore>);
}

/** Local-development store file (atomic writes, cross-process lock). */
function mainStoreDocument(): DocumentOptions<PlatformStore> {
  assertDurableStorage(platformStorageDriver());
  return {
    backend: createFileBackend(storePath),
    normalize: normalizeStoredStore,
    createInitial: createInitialStore,
  };
}

function analyticsDocument(): DocumentOptions<AnalyticsDocument> {
  assertDurableStorage(platformStorageDriver());
  return {
    backend: createFileBackend(analyticsPath),
    normalize: normalizeAnalyticsDocument,
    // Migration: the first write seeds this document from the analytics still in
    // the main store. Creation is conditional (create-if-absent), so concurrent
    // first writers end up with one document and the losers re-apply their
    // event on top of it; nothing is seeded or counted twice. The main store's
    // copy is left in place, frozen, so the previous release can still read it.
    createInitial: async () => {
      const store = await readMainStore();
      return {
        platformAnalytics: store.platformAnalytics,
        providerAnalytics: store.providerAnalytics,
        migratedFromMainStoreAt: new Date().toISOString(),
      };
    },
    maxAttempts: 6,
  };
}

/** Accounts, sessions, profiles, messages, uploads and payments. Never writes. */
async function readMainStore(): Promise<PlatformStore> {
  if (storeUsesPostgres()) {
    const snapshot = await readDatabaseStore(false);
    return normalizeStoredStore(snapshot.store);
  }
  return readDocument(mainStoreDocument());
}

/** Local-development analytics file. */
async function updateAnalytics<T>(updater: (analytics: AnalyticsDocument) => T) {
  return updateDocument(analyticsDocument(), updater);
}

/**
 * Local development only: there, analytics live in a separate file and are
 * recorded after the main write. With Postgres they commit in the same
 * transaction instead (see updateStoreWithAnalytics).
 */
async function recordAnalyticsSafely(updater: (analytics: AnalyticsDocument) => void) {
  try {
    await updateAnalytics(updater);
  } catch (error) {
    console.error("[platform-store] analytics update skipped:", error);
  }
}

function normalizeProviderAnalyticsMap(raw: Record<string, unknown> | undefined) {
  return Object.fromEntries(
    Object.entries(raw ?? {}).map(([userId, analytics]) => [
      userId,
      normalizeProviderAnalyticsRecord(userId, analytics as Partial<ProviderAnalyticsRecord>),
    ])
  );
}

/**
 * The full store as routes see it, with live analytics merged in. Read-only:
 * nothing is persisted, and changes to the returned object are discarded.
 */
export async function readStore(): Promise<PlatformStore> {
  if (storeUsesPostgres()) {
    const snapshot = await readDatabaseStore(true);
    const store = normalizeStoredStore(snapshot.store);
    store.platformAnalytics = normalizePlatformAnalyticsRecord(
      (snapshot.platformAnalytics ?? undefined) as Partial<PlatformAnalyticsRecord> | undefined
    );
    store.providerAnalytics = normalizeProviderAnalyticsMap(snapshot.providerAnalytics);
    return store;
  }
  const [store, analytics] = await Promise.all([
    readMainStore(),
    readDocument(analyticsDocument()).catch((error) => {
      // Unreadable analytics must not take accounts and messaging down with them.
      console.error("[platform-store] analytics unavailable, using last migrated copy:", error);
      return null;
    }),
  ]);
  if (analytics) {
    store.platformAnalytics = analytics.platformAnalytics;
    store.providerAnalytics = analytics.providerAnalytics;
  }
  return store;
}

/**
 * Read-modify-write on the main store. With Postgres the whole update runs in
 * one serialised transaction and resolves only after COMMIT; locally it is a
 * compare-and-swap file write. The updater may run more than once: only mutate
 * the store it is given, and do side effects (file deletes, emails) after this
 * resolves.
 */
export async function updateStore<T>(updater: (store: PlatformStore) => T | Promise<T>) {
  if (storeUsesPostgres()) return updateDatabaseStore(normalizeStoredStore, updater);
  return updateDocument(mainStoreDocument(), updater);
}

type StoreAnalyticsEvent =
  | { userId: string; event: ProviderAnalyticsEvent }
  | { userId: string; event: "remove" };

/**
 * Like updateStore, for changes that also move provider analytics. With
 * Postgres both commit in one transaction, so counts always match the records
 * they describe. Locally the analytics file is updated after the main write.
 */
async function updateStoreWithAnalytics<R>(
  updater: (
    store: PlatformStore
  ) =>
    | { result: R; analyticsEvents: StoreAnalyticsEvent[] }
    | Promise<{ result: R; analyticsEvents: StoreAnalyticsEvent[] }>
): Promise<R> {
  if (storeUsesPostgres()) {
    const outcome = await updateDatabaseStore(normalizeStoredStore, updater, (result, analytics) =>
      applyAnalyticsEvents(result.analyticsEvents, analytics)
    );
    return outcome.result;
  }
  const outcome = await updateDocument(mainStoreDocument(), updater);
  if (outcome.analyticsEvents.length) {
    await recordAnalyticsSafely((analytics) => {
      for (const item of outcome.analyticsEvents) {
        if (item.event === "remove") delete analytics.providerAnalytics[item.userId];
        else bumpProviderAnalytics(analytics, item.userId, item.event);
      }
    });
  }
  return outcome.result;
}

async function applyAnalyticsEvents(events: StoreAnalyticsEvent[], analytics: AnalyticsTransaction) {
  for (const item of events) {
    if (item.event === "remove") {
      await analytics.deleteProviderAnalytics(item.userId);
      continue;
    }
    const event = item.event;
    await analytics.updateProviderAnalytics(item.userId, (data) =>
      bumpedProviderAnalytics(item.userId, data, event)
    );
  }
}

function bumpedProviderAnalytics(userId: string, data: unknown, event: ProviderAnalyticsEvent) {
  const holder = {
    providerAnalytics: {
      [userId]: normalizeProviderAnalyticsRecord(userId, data as Partial<ProviderAnalyticsRecord>),
    },
  };
  bumpProviderAnalytics(holder, userId, event);
  return holder.providerAnalytics[userId] as unknown as Record<string, unknown>;
}

/**
 * The roles an account holds, always including its active role. Accounts
 * created before account-type switching have no `roles` array, so their
 * active role is the only one they hold.
 */
export function accountRoles(user: Pick<PlatformUser, "role" | "roles">): UserRole[] {
  return [...new Set([...(user.roles ?? []), user.role])];
}

function publicUser(user: PlatformUser): PublicPlatformUser {
  return {
    id: user.id,
    role: user.role,
    roles: accountRoles(user),
    name: user.name,
    email: user.email,
    phone: user.phone,
    location: user.location,
    category: user.category,
    emailVerifiedAt: user.emailVerifiedAt,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function findUserByEmail(store: PlatformStore, email: string) {
  const normalizedEmail = normalizeEmail(email);
  return store.users.find((item) => normalizeEmail(item.email) === normalizedEmail);
}

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const derivedKey = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt}:${derivedKey.toString("hex")}`;
}

function uniquePasswordAttempts(password: string) {
  return [...new Set([password, password.trim()])];
}

async function verifyPassword(password: string, storedHash: string) {
  const [salt, key] = storedHash.split(":");
  if (!salt || !key) {
    return uniquePasswordAttempts(password).some((attempt) => {
      const expected = Buffer.from(storedHash);
      const actual = Buffer.from(attempt);
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    });
  }

  for (const attempt of uniquePasswordAttempts(password)) {
    const expected = Buffer.from(key, "hex");
    const actual = (await scrypt(attempt, salt, 64)) as Buffer;
    if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
      return true;
    }
  }
  return false;
}

function hasRecoverablePasswordPlaceholder(storedHash: string) {
  return !storedHash || storedHash === "restored-from-signed-session";
}

function sessionSecret() {
  return (
    process.env.SESSION_SECRET ??
    process.env.NEXTAUTH_SECRET ??
    "kidcellence-development-session-secret"
  );
}

function signSessionBody(body: string) {
  return createHmac("sha256", sessionSecret()).update(body).digest("base64url");
}

function sessionEncryptionKey() {
  return createHash("sha256").update(sessionSecret()).digest();
}

function sealSessionPayload(payload: SignedSessionPayload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sessionEncryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    SESSION_TOKEN_VERSION,
    iv.toString("base64url"),
    ciphertext.toString("base64url"),
    tag.toString("base64url"),
  ].join(".");
}

function openSealedSessionToken(token: string) {
  const [version, iv, ciphertext, tag] = token.split(".");
  if (version !== SESSION_TOKEN_VERSION || !iv || !ciphertext || !tag) return null;

  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      sessionEncryptionKey(),
      Buffer.from(iv, "base64url")
    );
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8")) as SignedSessionPayload;
  } catch {
    return null;
  }
}

function createSignedSessionToken(user: PlatformUser, session: Omit<PlatformSession, "token">) {
  return sealSessionPayload({
    user: publicUser(user),
    passwordHash: user.passwordHash,
    session,
  });
}

function readSignedSessionToken(token: string) {
  const sealedPayload = openSealedSessionToken(token);
  if (sealedPayload) {
    if (
      !sealedPayload.user?.id ||
      !sealedPayload.session?.userId ||
      sealedPayload.user.id !== sealedPayload.session.userId
    ) {
      return null;
    }
    if (new Date(sealedPayload.session.expiresAt).getTime() <= Date.now()) return null;
    return sealedPayload;
  }

  const [version, body, signature] = token.split(".");
  if (version !== "v1" || !body || !signature) return null;

  const expected = Buffer.from(signSessionBody(body));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SignedSessionPayload;
    if (!payload.user?.id || !payload.session?.userId || payload.user.id !== payload.session.userId) {
      return null;
    }
    if (new Date(payload.session.expiresAt).getTime() <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function createSession(user: PlatformUser): PlatformSession {
  const createdAt = new Date();
  const expiresAt = new Date(createdAt);
  expiresAt.setDate(expiresAt.getDate() + 30);
  const session = {
    userId: user.id,
    role: user.role,
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  return {
    token: createSignedSessionToken(user, session),
    ...session,
  };
}

function createStarterProviderProfile(user: PlatformUser, now: string): ProviderProfileRecord {
  const category = user.category || "schools";
  const categoryLabel = getCategoryLabel(category);

  return {
    userId: user.id,
    displayName: user.name,
    category,
    location: user.location ?? "",
    bio: `${user.name} has joined Kidcellence as a ${categoryLabel.toLowerCase()} provider and is completing their profile.`,
    phone: user.phone ?? "",
    whatsapp: user.phone ?? "",
    services: [categoryLabel],
    experience: "Profile started",
    availability: "Contact provider",
    price: "",
    priceUnit: "termly",
    age: "",
    stayArrangement: "stay-out",
    workStartDate: "",
    willingToRelocate: false,
    childrenCount: "",
    workExperienceSummary: "",
    yearsExperience: "",
    references: "",
    nextOfKinName: "",
    nextOfKinPhone: "",
    nextOfKinRelationship: "",
    mission: "",
    vision: "",
    values: "",
    medicalAids: "",
    liveIn: false,
    published: true,
    verificationStatus: "not_submitted",
    verificationPaymentStatus: "unpaid",
    feeRows: [],
    savedAt: now,
  };
}

export async function createOrLoginUser(input: {
  mode: "signup" | "login";
  role: UserRole;
  name?: string;
  email: string;
  password: string;
  phone?: string;
  location?: string;
  category?: string;
}) {
  const email = normalizeEmail(input.email);
  const now = new Date().toISOString();
  const normalizedPassword = input.password.trim();

  return updateStore(async (store) => {
    let user = findUserByEmail(store, email);
    if (user) {
      const passwordMatches = await verifyPassword(input.password, user.passwordHash);
      if (!passwordMatches) {
        if (input.mode === "signup" && hasRecoverablePasswordPlaceholder(user.passwordHash)) {
          user.passwordHash = await hashPassword(normalizedPassword);
          user.email = email;
          if (isAdminEmail(email) && user.role !== "admin") {
            user.role = "admin";
          }
          user.lastLoginAt = now;
          const session = createSession(user);
          store.sessions = store.sessions
            .filter((item) => new Date(item.expiresAt).getTime() > Date.now())
            .concat(session);
          return { user: publicUser(user), session };
        }
        throw new Error(
          input.mode === "signup"
            ? "An account already exists for this email. Log in instead or reset your password."
            : "Incorrect email or password. Use Forgot password if this account already exists."
        );
      }
      if (!user.passwordHash.includes(":")) {
        user.passwordHash = await hashPassword(normalizedPassword);
      }
      user.email = email;
      if (isAdminEmail(email) && user.role !== "admin") {
        user.role = "admin";
      }
      user.lastLoginAt = now;
      const session = createSession(user);
      store.sessions = store.sessions
        .filter((item) => new Date(item.expiresAt).getTime() > Date.now())
        .concat(session);
      return { user: publicUser(user), session };
    }

    if (input.mode === "login" && input.role !== "admin") {
      throw new Error("Incorrect email or password.");
    }

    user = {
      // The random suffix keeps two sign-ups in the same millisecond distinct.
      id: `user-${Date.now()}-${randomBytes(4).toString("hex")}`,
      role: input.role,
      roles: [input.role],
      name: input.name?.trim() || (input.role === "provider" ? "New Provider" : input.role === "admin" ? "Admin" : "New Parent"),
      email,
      phone: input.phone?.trim(),
      location: input.location,
      category: input.category,
      passwordHash: await hashPassword(normalizedPassword),
      createdAt: now,
      lastLoginAt: now,
    };
    store.users.unshift(user);
    if (user.role === "provider") {
      store.providerProfiles[user.id] = createStarterProviderProfile(user, now);
    }
    const session = createSession(user);
    store.sessions.push(session);
    return { user: publicUser(user), session };
  });
}

function createAccountToken(userId: string, type: AccountTokenRecord["type"]) {
  const createdAt = new Date();
  const expiresAt = new Date(createdAt);
  expiresAt.setHours(expiresAt.getHours() + (type === "password-reset" ? 1 : 24));

  return {
    token: randomBytes(32).toString("hex"),
    userId,
    type,
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

export async function requestEmailVerification(email: string) {
  return updateStore((store) => {
    const user = findUserByEmail(store, email);
    if (!user) return null;
    if (user.emailVerifiedAt) return { token: null, alreadyVerified: true };

    const token = createAccountToken(user.id, "email-verification");
    store.accountTokens = store.accountTokens
      .filter((item) => !(item.userId === user.id && item.type === "email-verification" && !item.usedAt))
      .concat(token);
    return { token: token.token, alreadyVerified: false };
  });
}

export async function verifyEmailToken(token: string) {
  return updateStore((store) => {
    const accountToken = store.accountTokens.find(
      (item) => item.token === token && item.type === "email-verification"
    );
    if (!accountToken || accountToken.usedAt || new Date(accountToken.expiresAt).getTime() <= Date.now()) {
      return null;
    }

    const user = store.users.find((item) => item.id === accountToken.userId);
    if (!user) return null;

    const now = new Date().toISOString();
    user.emailVerifiedAt = now;
    accountToken.usedAt = now;
    return publicUser(user);
  });
}

export async function requestPasswordReset(email: string) {
  return updateStore((store) => {
    const user = findUserByEmail(store, email);
    if (!user) return null;

    const token = createAccountToken(user.id, "password-reset");
    store.accountTokens = store.accountTokens
      .filter((item) => !(item.userId === user.id && item.type === "password-reset" && !item.usedAt))
      .concat(token);
    return { token: token.token };
  });
}

export async function resetPasswordWithToken(token: string, password: string) {
  const passwordHash = await hashPassword(password);
  return updateStore((store) => {
    const accountToken = store.accountTokens.find(
      (item) => item.token === token && item.type === "password-reset"
    );
    if (!accountToken || accountToken.usedAt || new Date(accountToken.expiresAt).getTime() <= Date.now()) {
      return null;
    }

    const user = store.users.find((item) => item.id === accountToken.userId);
    if (!user) return null;

    const now = new Date().toISOString();
    user.passwordHash = passwordHash;
    accountToken.usedAt = now;
    store.revokedSessionTokens = [
      ...new Set([
        ...(store.revokedSessionTokens ?? []),
        ...store.sessions
          .filter((session) => session.userId === user.id)
          .map((session) => session.token),
      ]),
    ];
    store.sessions = store.sessions.filter((session) => session.userId !== user.id);
    return publicUser(user);
  });
}

export async function getSessionByToken(token?: string | null) {
  if (!token) return null;
  const store = await readMainStore();
  if (store.revokedSessionTokens.includes(token)) return null;
  const signedSession = readSignedSessionToken(token);
  const session = store.sessions.find((item) => item.token === token);
  if (session && new Date(session.expiresAt).getTime() > Date.now()) {
    const user = store.users.find((item) => item.id === session.userId);
    if (user) {
      if (signedSession?.passwordHash && !user.passwordHash.includes(":")) {
        await updateStore((nextStore) => {
          const nextUser = nextStore.users.find((item) => item.id === user.id);
          if (nextUser) nextUser.passwordHash = signedSession.passwordHash ?? nextUser.passwordHash;
        });
        user.passwordHash = signedSession.passwordHash;
      }
      return { session, user: publicUser(user) };
    }
  }

  if (!signedSession) return null;
  if (store.removedUserIds.includes(signedSession.user.id)) return null;

  await updateStore((nextStore) => {
    if (!nextStore.users.some((item) => item.id === signedSession.user.id)) {
      // Restoring a user from their cookie means the store had lost them.
      console.warn(
        `[platform-store] restored user ${signedSession.user.id} from a session cookie; ` +
          "the store had no record of this account"
      );
      nextStore.users.unshift({
        ...signedSession.user,
        passwordHash: signedSession.passwordHash ?? "restored-from-signed-session",
      });
    }
    nextStore.sessions = nextStore.sessions
      .filter((item) => new Date(item.expiresAt).getTime() > Date.now())
      .filter((item) => item.token !== token)
      .concat({ token, ...signedSession.session });
    nextStore.revokedSessionTokens = nextStore.revokedSessionTokens.filter(
      (item) => item !== token
    );
  });

  return {
    session: { token, ...signedSession.session },
    user: signedSession.user,
  };
}

export function sessionTokenFromRequest(request: Request) {
  const cookie = request.headers.get("cookie") ?? "";
  return cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE_NAME}=`))
    ?.split("=")[1];
}

export async function getSessionFromRequest(request: Request) {
  const token = sessionTokenFromRequest(request);
  return getSessionByToken(token ? decodeURIComponent(token) : null);
}

export async function revokeSessionToken(token?: string | null) {
  if (!token) return false;
  return updateStore((store) => {
    const decodedToken = decodeURIComponent(token);
    const before = store.sessions.length;
    store.sessions = store.sessions.filter((session) => session.token !== decodedToken);
    store.revokedSessionTokens = [
      ...new Set([...(store.revokedSessionTokens ?? []), decodedToken]),
    ];
    return store.sessions.length !== before;
  });
}

export function isAdminEmail(email: string) {
  const configuredEmails = (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  return [...BUILT_IN_ADMIN_EMAILS, ...configuredEmails].includes(
    email.trim().toLowerCase()
  );
}

/**
 * Switches which role is active for an account, adding it to the account's
 * held roles on first use. Provider and parent data are both retained, so
 * switching away and back never loses a listing, uploads, or verification.
 *
 * Admin is deliberately not switchable: it is granted only by the email
 * allowlist (see isAdminEmail), so a request can never escalate into it.
 */
export function isProviderCategory(category: unknown): category is string {
  return (
    typeof category === "string" &&
    PROVIDER_CATEGORY_OPTIONS.some((option) => option.id === category)
  );
}

export async function switchActiveRole(userId: string, target: UserRole, category?: string) {
  const now = new Date().toISOString();

  return updateStore((store) => {
    const user = store.users.find((item) => item.id === userId);
    if (!user) {
      throw new Error("Account not found.");
    }

    if (target === "admin" && !isAdminEmail(user.email)) {
      throw new Error("Admin access is not enabled for this email.");
    }

    // Allowlisted accounts are always admin, in either direction: they cannot
    // grant themselves admin (handled above) and cannot drop out of it here.
    // Letting them switch away would revoke their admin sessions and leave no
    // route back, since admin is not a switchable target.
    if (isAdminEmail(user.email) && target !== "admin") {
      throw new Error("Admin access is managed by Kidcellence for this email.");
    }

    user.roles = [...new Set([...accountRoles(user), target])];
    user.role = target;

    // A parent switching in has no category yet. Record the one they chose so
    // the starter listing does not fall back to "schools".
    if (target === "provider" && isProviderCategory(category) && !user.category) {
      user.category = category;
    }

    if (target === "provider" && !store.providerProfiles[userId]) {
      // Unlike signup, a switched-in listing starts unpublished so a settings
      // toggle never pushes an unfinished profile into search.
      store.providerProfiles[userId] = {
        ...createStarterProviderProfile(user, now),
        published: false,
      };
    }

    if (target === "parent" && !store.parentProfiles[userId]) {
      store.parentProfiles[userId] = {
        userId,
        fullName: user.name,
        dateOfBirth: "",
        nationality: "",
        location: user.location ?? "",
        phone: user.phone ?? "",
        bio: "",
        children: [],
        savedAt: now,
      };
    }

    // The role is sealed into the session token, so a stale cookie would keep
    // the old role until it expired. Revoke every existing session and issue a
    // fresh one carrying the new role. This runs even when the target role was
    // already active, so a no-op switch still leaves exactly one live token.
    const staleTokens = store.sessions
      .filter((item) => item.userId === userId)
      .map((item) => item.token);
    store.revokedSessionTokens = [
      ...new Set([...(store.revokedSessionTokens ?? []), ...staleTokens]),
    ];
    store.sessions = store.sessions.filter((item) => item.userId !== userId);

    const session = createSession(user);
    store.sessions = store.sessions
      .filter((item) => new Date(item.expiresAt).getTime() > Date.now())
      .concat(session);

    return { user: publicUser(user), session };
  });
}

type ProviderAnalyticsEvent = "profile-view" | "enquiry" | "message-received";

function ensureProviderAnalytics(store: Pick<AnalyticsDocument, "providerAnalytics">, userId: string) {
  store.providerAnalytics[userId] = normalizeProviderAnalyticsRecord(
    userId,
    store.providerAnalytics[userId]
  );
  return store.providerAnalytics[userId];
}

function bumpProviderAnalytics(
  store: Pick<AnalyticsDocument, "providerAnalytics">,
  userId: string,
  event: ProviderAnalyticsEvent,
  now = new Date()
) {
  const analytics = ensureProviderAnalytics(store, userId);
  const today = dateKey(now);
  let day = analytics.daily.find((item) => item.date === today);
  if (!day) {
    day = { date: today, profileViews: 0, enquiries: 0, messagesReceived: 0 };
    analytics.daily.push(day);
  }

  if (event === "profile-view") {
    analytics.profileViews += 1;
    analytics.lastViewedAt = now.toISOString();
    day.profileViews += 1;
  } else if (event === "enquiry") {
    analytics.enquiries += 1;
    analytics.lastEnquiryAt = now.toISOString();
    day.enquiries += 1;
  } else {
    analytics.messagesReceived += 1;
    analytics.lastMessageAt = now.toISOString();
    day.messagesReceived += 1;
  }

  analytics.daily = analytics.daily
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-90);
}

function sumAnalyticsDays(
  daily: ProviderAnalyticsDay[],
  field: keyof Omit<ProviderAnalyticsDay, "date">,
  days: number,
  offsetDays = 0
) {
  const keys = new Set<string>();
  const cursor = new Date();
  cursor.setUTCHours(0, 0, 0, 0);
  cursor.setUTCDate(cursor.getUTCDate() - offsetDays);

  for (let index = 0; index < days; index += 1) {
    keys.add(dateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  return daily.reduce((total, day) => total + (keys.has(day.date) ? day[field] : 0), 0);
}

function sumPlatformPageViews(
  daily: PlatformAnalyticsDay[],
  days: number,
  offsetDays = 0
) {
  const keys = new Set<string>();
  const cursor = new Date();
  cursor.setUTCHours(0, 0, 0, 0);
  cursor.setUTCDate(cursor.getUTCDate() - offsetDays);

  for (let index = 0; index < days; index += 1) {
    keys.add(dateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  return daily.reduce((total, day) => total + (keys.has(day.date) ? day.pageViews : 0), 0);
}

function sumPlatformVisitors(
  daily: PlatformAnalyticsDay[],
  days: number,
  offsetDays = 0
) {
  const keys = new Set<string>();
  const visitorIds = new Set<string>();
  const cursor = new Date();
  cursor.setUTCHours(0, 0, 0, 0);
  cursor.setUTCDate(cursor.getUTCDate() - offsetDays);

  for (let index = 0; index < days; index += 1) {
    keys.add(dateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }

  daily.forEach((day) => {
    if (!keys.has(day.date)) return;
    day.visitorIds.forEach((visitorId) => visitorIds.add(visitorId));
  });

  return visitorIds.size;
}

export function providerAnalyticsSummary(
  store: PlatformStore,
  userId: string
): ProviderAnalyticsSummary {
  const analytics = normalizeProviderAnalyticsRecord(userId, store.providerAnalytics[userId]);
  const sortedDaily = [...analytics.daily].sort((a, b) => a.date.localeCompare(b.date));

  return {
    profileViews: analytics.profileViews,
    enquiries: analytics.enquiries,
    messagesReceived: analytics.messagesReceived,
    engagement: analytics.enquiries + analytics.messagesReceived,
    todayViews: sumAnalyticsDays(sortedDaily, "profileViews", 1),
    last7DaysViews: sumAnalyticsDays(sortedDaily, "profileViews", 7),
    last28DaysViews: sumAnalyticsDays(sortedDaily, "profileViews", 28),
    previous28DaysViews: sumAnalyticsDays(sortedDaily, "profileViews", 28, 28),
    lastViewedAt: analytics.lastViewedAt,
    lastEnquiryAt: analytics.lastEnquiryAt,
    lastMessageAt: analytics.lastMessageAt,
    daily: sortedDaily.slice(-28),
  };
}

export function platformAnalyticsSummary(store: PlatformStore): PlatformAnalyticsSummary {
  const analytics = normalizePlatformAnalyticsRecord(store.platformAnalytics);
  const sortedDaily = [...analytics.daily].sort((a, b) => a.date.localeCompare(b.date));

  return {
    totalPageViews: analytics.pageViews,
    totalVisitors: analytics.visitorIds.length,
    todayPageViews: sumPlatformPageViews(sortedDaily, 1),
    todayVisitors: sumPlatformVisitors(sortedDaily, 1),
    last7DaysPageViews: sumPlatformPageViews(sortedDaily, 7),
    last7DaysVisitors: sumPlatformVisitors(sortedDaily, 7),
    last28DaysPageViews: sumPlatformPageViews(sortedDaily, 28),
    last28DaysVisitors: sumPlatformVisitors(sortedDaily, 28),
    previous28DaysPageViews: sumPlatformPageViews(sortedDaily, 28, 28),
    lastVisitedAt: analytics.lastVisitedAt,
    daily: sortedDaily.slice(-28).map((day) => ({
      date: day.date,
      pageViews: day.pageViews,
      visitors: day.visitorIds.length,
    })),
    topPages: Object.values(analytics.pages)
      .sort((a, b) => b.pageViews - a.pageViews)
      .slice(0, 5),
  };
}

function cleanAnalyticsPath(pathname: string) {
  const normalized = pathname.trim();
  if (!normalized.startsWith("/")) return "/";
  return normalized.split("?")[0]?.slice(0, 160) || "/";
}

export async function recordPlatformPageView(input: {
  visitorId: string;
  pathname: string;
}) {
  const visitorId = input.visitorId.trim().slice(0, 128);
  const pathname = cleanAnalyticsPath(input.pathname);

  if (!visitorId || pathname.startsWith("/admin") || pathname.startsWith("/api")) {
    return false;
  }

  // A failure to persist throws: the route answers 503 rather than claiming a
  // page view was recorded when it was not.
  const record = (raw: Partial<PlatformAnalyticsRecord> | undefined) => {
    const analytics = normalizePlatformAnalyticsRecord(raw);
    const now = new Date();
    const today = dateKey(now);
    let day = analytics.daily.find((item) => item.date === today);
    if (!day) {
      day = { date: today, pageViews: 0, visitorIds: [] };
      analytics.daily.push(day);
    }

    analytics.pageViews += 1;
    analytics.lastVisitedAt = now.toISOString();

    if (!analytics.visitorIds.includes(visitorId)) {
      analytics.visitorIds.push(visitorId);
    }
    if (!day.visitorIds.includes(visitorId)) {
      day.visitorIds.push(visitorId);
    }
    day.pageViews += 1;

    const page = analytics.pages[pathname] ?? {
      path: pathname,
      pageViews: 0,
    };
    page.pageViews += 1;
    page.lastVisitedAt = now.toISOString();
    analytics.pages[pathname] = page;

    analytics.daily = analytics.daily
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-90);
    return analytics;
  };

  if (storeUsesPostgres()) {
    return updateDatabasePlatformAnalytics((data) => ({
      data: record(data as Partial<PlatformAnalyticsRecord>) as unknown as Record<string, unknown>,
      result: true,
    }));
  }
  return updateAnalytics((store) => {
    store.platformAnalytics = record(store.platformAnalytics);
    return true;
  });
}

export async function recordProviderProfileView(
  providerId: string,
  viewerUserId?: string
) {
  const providerUserId = providerAccountUserId({ id: providerId } as Provider);
  if (!providerUserId || providerUserId === viewerUserId) return false;

  const store = await readMainStore();
  const user = store.users.find((item) => item.id === providerUserId && item.role === "provider");
  const profile = store.providerProfiles[providerUserId];
  if (!user || !profile?.published) return false;

  // Persistence failures throw; the route reports them instead of answering ok.
  if (storeUsesPostgres()) {
    await updateDatabaseProviderAnalytics(providerUserId, (data) =>
      bumpedProviderAnalytics(providerUserId, data, "profile-view")
    );
    return true;
  }
  return updateAnalytics((analytics) => {
    bumpProviderAnalytics(analytics, providerUserId, "profile-view");
    return true;
  });
}

export async function saveParentProfile(
  userId: string,
  input: Omit<ParentProfileRecord, "userId" | "savedAt">
) {
  return updateStore((store) => {
    const user = store.users.find((item) => item.id === userId && item.role === "parent");
    if (!user) throw new Error("Parent account not found.");

    const profile = {
      userId,
      ...input,
      savedAt: new Date().toISOString(),
    };
    user.name = input.fullName;
    user.phone = input.phone;
    user.location = input.location;
    store.parentProfiles[userId] = profile;
    return { profile, user: publicUser(user) };
  });
}

export async function saveProviderProfile(
  userId: string,
  profile: Omit<ProviderProfileRecord, "userId" | "savedAt">
) {
  return updateStore((store) => {
    const existing = store.providerProfiles[userId];
    const record = {
      ...(existing ?? {}),
      ...profile,
      userId,
      // Owned by the verification flow and admins, not by profile edits. The
      // route reads the status before this commit, so taking the caller's value
      // could undo an approval that landed in between.
      verificationStatus: existing?.verificationStatus ?? profile.verificationStatus,
      verificationPaymentStatus:
        existing?.verificationPaymentStatus ?? profile.verificationPaymentStatus ?? "unpaid",
      verificationFeeAmount: existing?.verificationFeeAmount ?? profile.verificationFeeAmount,
      verificationFeeCurrency:
        existing?.verificationFeeCurrency ?? profile.verificationFeeCurrency,
      verificationFeePaidAt: existing?.verificationFeePaidAt ?? profile.verificationFeePaidAt,
      verificationPaymentReference:
        existing?.verificationPaymentReference ?? profile.verificationPaymentReference,
      verificationPackageId: existing?.verificationPackageId ?? profile.verificationPackageId,
      verificationPackageName:
        existing?.verificationPackageName ?? profile.verificationPackageName,
      savedAt: new Date().toISOString(),
    };
    store.providerProfiles[userId] = record;
    return record;
  });
}

export async function recordVerificationPayment(userId: string, packageId?: string) {
  return updateStore((store) => {
    const user = store.users.find((item) => item.id === userId && item.role === "provider");
    const profile = store.providerProfiles[userId];
    if (!user || !profile) {
      throw new Error("Complete and save your provider profile before paying for verification.");
    }
    if (profile.verificationStatus === "approved") {
      throw new Error("This provider profile is already verified.");
    }
    // Idempotent: a repeated or retried call for an already-paid profile
    // returns the recorded payment instead of recording a second one.
    if (profile.verificationPaymentStatus === "paid") {
      return {
        status: profile.verificationPaymentStatus,
        amount: profile.verificationFeeAmount,
        currency: profile.verificationFeeCurrency,
        paidAt: profile.verificationFeePaidAt,
        reference: profile.verificationPaymentReference,
        packageId: profile.verificationPackageId,
        packageName: profile.verificationPackageName,
      };
    }
    const selectedPackage = categorySupportsVettingPackages(profile.category)
      ? getVettingPackage(packageId)
      : null;
    if (categorySupportsVettingPackages(profile.category) && !selectedPackage) {
      throw new Error("Choose a Standard or VIP vetting package before paying.");
    }

    profile.verificationPaymentStatus = "paid";
    profile.verificationFeeAmount = selectedPackage?.price ?? VERIFICATION_FEE.amount;
    profile.verificationFeeCurrency = selectedPackage?.currency ?? VERIFICATION_FEE.currency;
    profile.verificationFeePaidAt = new Date().toISOString();
    profile.verificationPaymentReference = `${selectedPackage ? "vetting" : "verify"}-${userId}-${Date.now()}`;
    profile.verificationPackageId = selectedPackage?.id;
    profile.verificationPackageName = selectedPackage?.name;

    return {
      status: profile.verificationPaymentStatus,
      amount: profile.verificationFeeAmount,
      currency: profile.verificationFeeCurrency,
      paidAt: profile.verificationFeePaidAt,
      reference: profile.verificationPaymentReference,
      packageId: profile.verificationPackageId,
      packageName: profile.verificationPackageName,
    };
  });
}

export async function listUploads(userId: string, type?: PlatformUploadRecord["type"]) {
  const store = await readMainStore();
  return store.uploads
    .filter((upload) => upload.userId === userId && (!type || upload.type === type))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getUploadForUser(id: string, userId: string) {
  const store = await readMainStore();
  return store.uploads.find((upload) => upload.id === id && upload.userId === userId) ?? null;
}

export async function getPublishedProviderMediaUpload(id: string) {
  const store = await readMainStore();
  const upload = store.uploads.find(
    (item) =>
      item.id === id &&
      (item.type === "gallery" ||
        item.type === "profile-image" ||
        item.type === "cover-image" ||
        (item.type === "document" && item.documentKey === "company-profile")) &&
      store.providerProfiles[item.userId]?.published
  );
  return upload ?? null;
}

export async function getVerificationUploadForAdmin(id: string) {
  const store = await readMainStore();
  const upload = store.uploads.find(
    (item) =>
      item.id === id &&
      item.type === "document" &&
      store.verifications.pendingProviders.some(
        (pending) => pending.userId === item.userId
      )
  );
  return upload ?? null;
}

function uploadBlobKey(storagePath: string) {
  return storagePath.startsWith(BLOB_PATH_PREFIX)
    ? storagePath.slice(BLOB_PATH_PREFIX.length)
    : storagePath;
}

export function uploadStoragePath(userId: string, id: string, fileName: string) {
  if (uploadsUseBlobs()) {
    return `${BLOB_PATH_PREFIX}${UPLOAD_BLOB_PREFIX}${userId}/${id}-${fileName}`;
  }

  return path.join(uploadRootPath, userId, `${id}-${fileName}`);
}

export async function saveUploadFile(storagePath: string, contents: Buffer) {
  if (storagePath.startsWith(BLOB_PATH_PREFIX)) {
    const arrayBuffer = new Uint8Array(contents).buffer;
    await uploadBlobStore().set(uploadBlobKey(storagePath), arrayBuffer);
    return;
  }

  await mkdir(path.dirname(storagePath), { recursive: true });
  await writeFile(storagePath, contents);
}

export async function readUploadFile(storagePath: string) {
  if (storagePath.startsWith(BLOB_PATH_PREFIX)) {
    const file = await uploadBlobStore().get(uploadBlobKey(storagePath), {
      type: "arrayBuffer",
    });
    return file ? Buffer.from(file as ArrayBuffer) : null;
  }

  return readFile(storagePath).catch(() => null);
}

export async function deleteUploadFile(storagePath: string) {
  if (storagePath.startsWith(BLOB_PATH_PREFIX)) {
    await uploadBlobStore().delete(uploadBlobKey(storagePath));
    return;
  }

  await rm(storagePath, { force: true });
}

export async function recordUpload(upload: PlatformUploadRecord) {
  return updateStore((store) => {
    store.uploads = [
      upload,
      ...store.uploads.filter(
        (item) =>
          !(
            (upload.type === "document" || upload.type === "profile-image" || upload.type === "cover-image") &&
            item.type === upload.type &&
            item.userId === upload.userId &&
            (upload.type === "profile-image" || upload.type === "cover-image" || item.documentKey === upload.documentKey)
          )
      ),
    ];
    return upload;
  });
}

export async function removeUpload(id: string, userId: string) {
  return updateStore((store) => {
    const upload = store.uploads.find((item) => item.id === id && item.userId === userId);
    if (!upload) return null;
    store.uploads = store.uploads.filter((item) => item.id !== id);
    return upload;
  });
}

function providerAccountUserId(provider: Provider) {
  return provider.id.startsWith("account-") ? provider.id.slice("account-".length) : undefined;
}

/**
 * Admins message providers from the parent side of a conversation, under the
 * team name, so providers see and answer it in their normal inbox.
 */
export const ADMIN_MESSAGE_SENDER_NAME = "Kidcellence Team";

function isParentSide(role: UserRole) {
  return role === "parent" || role === "admin";
}

function userAvatar(name: string) {
  return `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`;
}

function buildStoredConversation(
  provider: Provider,
  parentUserId: string,
  parentName: string
): StoredConversation {
  return {
    id: `conversation-${parentUserId}-${provider.id}`,
    parentUserId,
    parentName,
    providerId: provider.id,
    providerUserId: providerAccountUserId(provider),
    providerName: provider.name,
    participant: provider.name,
    participantImage: provider.image,
    lastMessage: "Conversation started",
    timestamp: "now",
    unread: 0,
    unreadForParent: 0,
    unreadForProvider: 0,
    messages: [],
  };
}

function conversationForViewer(conversation: StoredConversation, viewerUserId: string) {
  const viewerIsParent = conversation.parentUserId === viewerUserId;
  return {
    ...conversation,
    participant: viewerIsParent ? conversation.providerName : conversation.parentName,
    participantImage: viewerIsParent
      ? conversation.participantImage
      : userAvatar(conversation.parentName),
    unread: viewerIsParent
      ? conversation.unreadForParent ?? 0
      : conversation.unreadForProvider ?? conversation.unread ?? 0,
    messages: conversation.messages.map((message) => ({
      ...message,
      isOwn: message.senderId === viewerUserId,
    })),
  };
}

export async function getStoredConversations(
  viewerUserId: string,
  viewerRole: UserRole,
  providerId?: string | null
) {
  const store = await readMainStore();
  const ownedConversations = store.conversations.filter((conversation) =>
    isParentSide(viewerRole)
      ? conversation.parentUserId === viewerUserId
      : viewerRole === "provider" && conversation.providerUserId === viewerUserId
  );

  if (!isParentSide(viewerRole) || !providerId) {
    return ownedConversations.map((conversation) =>
      conversationForViewer(conversation, viewerUserId)
    );
  }

  const existing = ownedConversations.find(
    (conversation) => conversation.providerId === providerId
  );
  if (existing) {
    return ownedConversations.map((conversation) =>
      conversationForViewer(conversation, viewerUserId)
    );
  }

  const provider = allProvidersFromStore(store).find((item) => item.id === providerId);
  if (!provider) {
    return ownedConversations.map((conversation) =>
      conversationForViewer(conversation, viewerUserId)
    );
  }

  // Admins can only message providers with an account to receive it.
  if (viewerRole === "admin" && !providerAccountUserId(provider)) {
    return ownedConversations.map((conversation) =>
      conversationForViewer(conversation, viewerUserId)
    );
  }
  const parent = store.users.find((user) => user.id === viewerUserId);
  const draft = buildStoredConversation(
    provider,
    viewerUserId,
    viewerRole === "admin" ? ADMIN_MESSAGE_SENDER_NAME : parent?.name ?? "Parent"
  );
  return [
    conversationForViewer(draft, viewerUserId),
    ...ownedConversations.map((conversation) =>
      conversationForViewer(conversation, viewerUserId)
    ),
  ];
}

export async function appendConversationMessage(input: {
  viewerUserId: string;
  viewerRole: UserRole;
  conversationId?: string | null;
  text: string;
  providerId?: string | null;
  /**
   * Optional client-generated id for this send. A retry carrying the same id
   * returns the message already stored instead of saving it twice.
   */
  clientMessageId?: string | null;
}) {
  return updateStoreWithAnalytics<{
    message: Message & { clientMessageId?: string };
    conversation: ReturnType<typeof conversationForViewer> | null;
  }>((store) => {
    // Reset on every attempt: the updater can re-run.
    const analyticsEvents: StoreAnalyticsEvent[] = [];
    let startedProviderConversationUserId: string | undefined;
    const clientMessageId = input.clientMessageId?.trim() || undefined;

    if (clientMessageId) {
      for (const conversation of store.conversations) {
        const ownsConversation =
          isParentSide(input.viewerRole)
            ? conversation.parentUserId === input.viewerUserId
            : conversation.providerUserId === input.viewerUserId;
        if (!ownsConversation) continue;
        const previous = conversation.messages.find(
          (message) =>
            (message as Message & { clientMessageId?: string }).clientMessageId === clientMessageId &&
            message.senderId === input.viewerUserId
        );
        if (previous) {
          return {
            result: {
              message: { ...previous, isOwn: true },
              conversation: conversationForViewer(conversation, input.viewerUserId),
            },
            analyticsEvents,
          };
        }
      }
    }

    if (isParentSide(input.viewerRole) && input.providerId) {
      const existing = store.conversations.find(
        (conversation) =>
          conversation.parentUserId === input.viewerUserId &&
          conversation.providerId === input.providerId
      );
      const provider = allProvidersFromStore(store).find(
        (item) => item.id === input.providerId
      );
      const parent = store.users.find((user) => user.id === input.viewerUserId);
      const canStart =
        input.viewerRole === "admin" ? Boolean(provider && providerAccountUserId(provider)) : true;
      if (!existing && provider && parent && canStart) {
        const conversation = buildStoredConversation(
          provider,
          input.viewerUserId,
          input.viewerRole === "admin" ? ADMIN_MESSAGE_SENDER_NAME : parent.name
        );
        startedProviderConversationUserId = conversation.providerUserId;
        store.conversations.unshift(conversation);
      }
    }

    const message: Message & { clientMessageId?: string } = {
      id: randomUUID(),
      senderId: input.viewerUserId,
      text: input.text,
      timestamp: new Date().toISOString(),
      isOwn: true,
      ...(clientMessageId ? { clientMessageId } : {}),
    };

    const conversation = store.conversations.find((item) => {
      const ownsConversation =
        isParentSide(input.viewerRole)
          ? item.parentUserId === input.viewerUserId
          : input.viewerRole === "provider" && item.providerUserId === input.viewerUserId;
      if (!ownsConversation) return false;
      if (input.conversationId && item.id === input.conversationId) return true;
      return (
        isParentSide(input.viewerRole) &&
        Boolean(input.providerId) &&
        item.providerId === input.providerId
      );
    });
    if (!conversation) return { result: { message, conversation: null }, analyticsEvents };

    conversation.messages.push(message);
    conversation.lastMessage = input.text;
    conversation.timestamp = "now";
    if (isParentSide(input.viewerRole)) {
      conversation.unreadForParent = 0;
      conversation.unreadForProvider = (conversation.unreadForProvider ?? 0) + 1;
      conversation.unread = conversation.unreadForProvider;
      // Admin messages are not parent enquiries, so they stay out of provider analytics.
      if (conversation.providerUserId && input.viewerRole === "parent") {
        if (startedProviderConversationUserId === conversation.providerUserId) {
          analyticsEvents.push({ userId: conversation.providerUserId, event: "enquiry" });
        }
        analyticsEvents.push({ userId: conversation.providerUserId, event: "message-received" });
      }
    } else {
      conversation.unreadForProvider = 0;
      conversation.unreadForParent = (conversation.unreadForParent ?? 0) + 1;
      conversation.unread = conversation.unreadForParent;
    }
    return {
      result: {
        message,
        conversation: conversationForViewer(conversation, input.viewerUserId),
      },
      analyticsEvents,
    };
  });
}

/**
 * Admin-only hard delete of a provider account and everything tied to it.
 * Admin accounts cannot be removed this way.
 */
type RemoveProviderResult =
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "removed"; name: string; uploadPaths: string[] };

export async function removeProviderAccount(userId: string): Promise<RemoveProviderResult> {
  const result = await updateStoreWithAnalytics<RemoveProviderResult>((store) => {
    const user = store.users.find((item) => item.id === userId);
    const profile = store.providerProfiles[userId];
    if (!user && !profile) return { result: { status: "not_found" as const }, analyticsEvents: [] };
    if (user && (accountRoles(user).includes("admin") || isAdminEmail(user.email))) {
      return { result: { status: "forbidden" as const }, analyticsEvents: [] };
    }

    const uploadPaths = store.uploads
      .filter((upload) => upload.userId === userId)
      .map((upload) => upload.path);
    const sessionTokens = store.sessions
      .filter((session) => session.userId === userId)
      .map((session) => session.token);

    store.users = store.users.filter((item) => item.id !== userId);
    store.sessions = store.sessions.filter((session) => session.userId !== userId);
    store.revokedSessionTokens = [
      ...new Set([...store.revokedSessionTokens, ...sessionTokens]),
    ];
    store.removedUserIds = [...new Set([...store.removedUserIds, userId])];
    store.accountTokens = store.accountTokens.filter((token) => token.userId !== userId);
    delete store.parentProfiles[userId];
    delete store.providerProfiles[userId];
    delete store.providerAnalytics[userId];
    store.uploads = store.uploads.filter((upload) => upload.userId !== userId);
    store.conversations = store.conversations.filter(
      (conversation) =>
        conversation.parentUserId !== userId &&
        conversation.providerUserId !== userId &&
        conversation.providerId !== `account-${userId}`
    );
    store.verifications.pendingProviders = store.verifications.pendingProviders.filter(
      (item) => item.userId !== userId
    );
    store.verifications.approvedProviders = store.verifications.approvedProviders.filter(
      (item) => item.userId !== userId
    );

    return {
      result: {
        status: "removed" as const,
        name: profile?.displayName || user?.name || "Provider",
        uploadPaths,
      },
      analyticsEvents: [{ userId, event: "remove" as const }],
    };
  });

  // Files are deleted only after the records are committed: a failed commit
  // must never leave records pointing at files that no longer exist.
  if (result.status === "removed") {
    await Promise.all(
      result.uploadPaths.map((storagePath) => deleteUploadFile(storagePath).catch(() => undefined))
    );
  }

  return result;
}

export async function decideVerification(id: string, action: "approve" | "reject") {
  return updateStore((store) => {
    const pending = store.verifications.pendingProviders.find((item) => item.id === id);
    if (!pending) return store.verifications;

    store.verifications.pendingProviders = store.verifications.pendingProviders.filter(
      (item) => item.id !== id
    );

    if (action === "approve") {
      store.verifications.approvedProviders.unshift({
        id: `approved-${pending.id}`,
        userId: pending.userId,
        name: pending.name,
        category: pending.category,
        verified: true,
        date: new Date().toISOString().slice(0, 10),
      });
    } else {
      store.verifications.rejectedCount += 1;
    }
    if (pending.userId && store.providerProfiles[pending.userId]) {
      store.providerProfiles[pending.userId].verificationStatus =
        action === "approve" ? "approved" : "rejected";
    }

    return store.verifications;
  });
}

export async function submitProviderVerification(userId: string) {
  return updateStore((store) => {
    const user = store.users.find((item) => item.id === userId && item.role === "provider");
    const profile = store.providerProfiles[userId];
    if (!user || !profile) {
      throw new Error("Complete and save your provider profile before submitting verification.");
    }
    if (profile.verificationStatus === "approved") {
      throw new Error("This provider profile is already verified.");
    }
    if (effectiveVerificationPayment(profile, user).status !== "paid") {
      throw new Error("Pay the verification fee before submitting documents for review.");
    }

    const documents = store.uploads.filter(
      (upload) => upload.userId === userId && upload.type === "document"
    );
    const profileImages = store.uploads.filter(
      (upload) => upload.userId === userId && upload.type === "profile-image"
    );
    const coverImages = store.uploads.filter(
      (upload) => upload.userId === userId && upload.type === "cover-image"
    );
    const galleryImages = store.uploads.filter(
      (upload) => upload.userId === userId && upload.type === "gallery"
    );
    const missingProfileFields = missingVerificationProfileFields(profile, {
      profileImageUploaded: profileImages.length > 0,
      coverImageUploaded: coverImages.length > 0,
      galleryCount: galleryImages.length,
    });
    if (missingProfileFields.length > 0) {
      throw new Error(
        `Complete required verification details before submitting: ${missingProfileFields.join(
          ", "
        )}.`
      );
    }
    const missingDocuments = missingVerificationDocuments(
      profile.category,
      documents.map((document) => document.documentKey ?? "")
    );
    if (missingDocuments.length > 0) {
      throw new Error(
        `Upload required verification documents before submitting: ${missingDocuments
          .map((document) => document.label)
          .join(", ")}.`
      );
    }

    const existing = store.verifications.pendingProviders.find(
      (item) => item.userId === userId
    );
    const submission: PendingVerification = {
      id: existing?.id ?? `provider-${userId}`,
      userId,
      name: profile.displayName || user.name,
      category: getCategoryLabel(profile.category),
      location: profile.location || user.location || "Botswana",
      submittedDate: new Date().toISOString().slice(0, 10),
      documents: documents.map((document) => document.label),
      image: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(
        profile.displayName || user.name
      )}`,
      status: "pending",
    };
    store.verifications.pendingProviders = [
      submission,
      ...store.verifications.pendingProviders.filter((item) => item.userId !== userId),
    ];
    profile.verificationStatus = "pending";
    return submission;
  });
}
