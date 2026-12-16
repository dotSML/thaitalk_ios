import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type Auth,
  type UserCredential,
} from 'firebase/auth';
import {
  disableNetwork,
  enableNetwork,
  getFirestore,
  initializeFirestore,
  type Firestore,
} from 'firebase/firestore';

interface FirebaseAppletConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
}

let configModules: Record<string, { default: FirebaseAppletConfig }> = {};
try {
  configModules = import.meta.glob<{ default: FirebaseAppletConfig }>(
    '../firebase-applet-config.json',
    { eager: true }
  );
} catch {
  // Outside Vite (e.g., Node unit tests running directly under tsx), import.meta.glob is unavailable.
  configModules = {};
}

const rawConfig = Object.values(configModules)[0]?.default ?? null;

export const isFirebaseConfigured = Boolean(
  rawConfig &&
    typeof rawConfig.projectId === 'string' &&
    rawConfig.projectId.trim() !== '' &&
    rawConfig.projectId !== 'remixed-project-id' &&
    typeof rawConfig.apiKey === 'string' &&
    rawConfig.apiKey.trim() !== ''
);

let appInstance: FirebaseApp | null = null;
let dbInstance: Firestore | null = null;
let authInstance: Auth | null = null;

if (isFirebaseConfigured && rawConfig) {
  appInstance = getApps().length > 0 ? getApp() : initializeApp(rawConfig);
  try {
    dbInstance = rawConfig.firestoreDatabaseId
      ? initializeFirestore(
          appInstance,
          { experimentalAutoDetectLongPolling: true },
          rawConfig.firestoreDatabaseId
        )
      : initializeFirestore(appInstance, {
          experimentalAutoDetectLongPolling: true,
        });
  } catch {
    // Already initialized (e.g. hot reload): fall back to existing instance
    dbInstance = rawConfig.firestoreDatabaseId
      ? getFirestore(appInstance, rawConfig.firestoreDatabaseId)
      : getFirestore(appInstance);
  }
  authInstance = getAuth(appInstance);
}

export const db: Firestore | null = dbInstance;
export const auth: Auth | null = authInstance;

export function requireFirestoreDb(): Firestore {
  if (!dbInstance) {
    throw new Error(
      'Couple Room cloud sync is not configured in this environment.'
    );
  }
  return dbInstance;
}

let inFlightNetworkRecovery: Promise<void> | null = null;

/**
 * Safely recycles Firestore's streaming WebChannel after mobile OS backgrounding /
 * screen lock / offline->online transitions so onSnapshot listeners and pending
 * writes resume immediately without requiring an app force-quit.
 */
export async function recoverFirestoreNetwork(): Promise<void> {
  if (!dbInstance) return;
  if (inFlightNetworkRecovery) {
    return inFlightNetworkRecovery;
  }
  const targetDb = dbInstance;
  const bounded = (op: Promise<void>, ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      op.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        }
      );
    });

  inFlightNetworkRecovery = (async () => {
    try {
      await bounded(disableNetwork(targetDb), 2_500);
    } finally {
      await bounded(enableNetwork(targetDb), 3_500);
    }
  })().finally(() => {
    inFlightNetworkRecovery = null;
  });

  return inFlightNetworkRecovery;
}

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export async function signInWithGoogle(): Promise<UserCredential> {
  if (!isFirebaseConfigured || !authInstance) {
    throw new Error(
      'Couple Room cloud sync is not configured in this preview environment.'
    );
  }
  return signInWithPopup(authInstance, googleProvider);
}

export async function signOutUser(): Promise<void> {
  if (!isFirebaseConfigured || !authInstance) {
    return;
  }
  await signOut(authInstance);
}

export async function getCurrentUserIdToken(): Promise<string | null> {
  const user = authInstance?.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken();
  } catch {
    return null;
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  code?: string;
  operationType: OperationType;
  path: string | null;
  authenticated: boolean;
  emailVerified: boolean;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = authInstance?.currentUser;
  const code =
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    ...(code ? { code } : {}),
    operationType,
    path,
    authenticated: Boolean(currentUser),
    emailVerified: Boolean(currentUser?.emailVerified),
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}
