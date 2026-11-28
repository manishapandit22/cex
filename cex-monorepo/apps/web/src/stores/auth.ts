import { create } from 'zustand';
import { ApiError } from '@/lib/api';
import { api, onSessionLost, ws } from '@/lib/client';

export type AuthStatus = 'unknown' | 'authenticated' | 'anonymous';

interface Claims { sub: string; role: string; }

/** The `sub` and `role` in an access token. Only for display and routing; the server checks the signature on every call. */
export function readClaims(token: string): Claims | null {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown; role?: unknown };
    return typeof json.sub === 'string' ? { sub: json.sub, role: typeof json.role === 'string' ? json.role : 'USER' } : null;
  } catch {
    return null;
  }
}

interface AuthState {
  status: AuthStatus;
  userId: string | null;
  role: string | null;
  email: string | null;
  /** Gets a session from the refresh cookie, if there is one. Called once when the app loads. */
  restore(): Promise<void>;
  signIn(email: string, password: string): Promise<void>;
  signUp(email: string, password: string): Promise<void>;
  signOut(): Promise<void>;
}

const anonymous = { status: 'anonymous' as const, userId: null, role: null, email: null };

export const useAuth = create<AuthState>()((set, get) => {
  const begin = async (token: string): Promise<void> => {
    const claims = readClaims(token);
    if (!claims) throw new ApiError(500, 'BAD_TOKEN', 'The server sent a token this app cannot read.');
    set({ status: 'authenticated', userId: claims.sub, role: claims.role });
    try {
      const { user } = await api.me();
      set({ email: user.email });
    } catch {
      // The email is cosmetic; being signed in does not depend on it.
    }
    ws().connect();
  };

  onSessionLost(() => {
    ws().close();
    set(anonymous);
  });

  return {
    status: 'unknown', userId: null, role: null, email: null,

    async restore() {
      if (get().status !== 'unknown') return;
      if (await api.refresh()) await begin(api.getAccessToken() as string);
      else set(anonymous);
    },

    async signIn(email, password) {
      await begin(await api.signIn(email, password));
    },

    async signUp(email, password) {
      await api.signUp(email, password);
      await begin(await api.signIn(email, password));
    },

    async signOut() {
      try {
        await api.signOut();
      } finally {
        ws().close();
        set(anonymous);
      }
    },
  };
});
