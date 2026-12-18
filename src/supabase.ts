import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';

const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL || '').trim();
const supabaseAnonKey = (
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
  ''
).trim();

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: true,
      },
    })
  : null;

export interface AuthUser {
  uid: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
}

export function mapSupabaseSessionUser(session: Session | null): AuthUser | null {
  const u = session?.user;
  if (!u?.id || !u.email) return null;
  const displayName =
    String(
      u.user_metadata?.full_name ||
        u.user_metadata?.name ||
        u.user_metadata?.display_name ||
        u.email.split('@')[0] ||
        'User',
    ).trim() || 'User';

  const emailVerified = Boolean(
    u.email_confirmed_at ||
      u.confirmed_at ||
      u.user_metadata?.email_verified === true ||
      u.app_metadata?.provider === 'google',
  );

  return {
    uid: u.id,
    email: u.email,
    displayName,
    emailVerified,
  };
}

export async function getSupabaseAccessToken(): Promise<string> {
  if (!supabase) {
    throw new Error('Supabase frontend config (VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY) is missing.');
  }
  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session?.access_token) {
    throw new Error('Not signed in.');
  }
  return data.session.access_token;
}

export async function signInWithGoogle(): Promise<void> {
  if (!supabase) {
    throw new Error(
      'Supabase login is not configured yet. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
    );
  }

  const inIframe = (() => {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  })();

  const redirectTo = window.location.origin;

  if (!inIframe) {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo },
    });
    if (error) throw error;
    return;
  }

  // Inside an embedded iframe (like AI Studio preview), Google blocks iframe redirects.
  // Request the OAuth URL without redirecting the iframe, and open it in a popup window.
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo,
      skipBrowserRedirect: true,
    },
  });
  if (error) throw error;
  if (!data?.url) {
    throw new Error('Could not start Google sign-in flow.');
  }

  const width = 520;
  const height = 640;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));

  const popup = window.open(
    data.url,
    'kall_google_oauth',
    `width=${width},height=${height},left=${left},top=${top},noopener=no`,
  );

  if (!popup) {
    throw new Error(
      'Sign-in popup was blocked by your browser. Please allow popups for this site and try again.',
    );
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.clearInterval(pollTimer);
      window.removeEventListener('storage', onStorage);
      subscription.unsubscribe();
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (!popup.closed) popup.close();
      } catch {
        // ignore cross-origin close check
      }
      resolve();
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (session?.access_token) {
        finish();
      }
    });

    const onStorage = () => {
      void supabase.auth.getSession().then(({ data: sessionData }) => {
        if (sessionData.session?.access_token) {
          finish();
        }
      });
    };
    window.addEventListener('storage', onStorage);

    const pollTimer = window.setInterval(() => {
      void supabase.auth.getSession().then(({ data: sessionData }) => {
        if (sessionData.session?.access_token) {
          finish();
          return;
        }
        if (popup.closed && !settled) {
          settled = true;
          cleanup();
          reject(new Error('Google sign-in window was closed before completing login.'));
        }
      });
    }, 600);
  });
}

export async function signInWithEmail(email: string, password: string): Promise<void> {
  if (!supabase) {
    throw new Error(
      'Supabase login is not configured yet. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
    );
  }
  const { error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password,
  });
  if (error) throw error;
}

export async function signUpWithEmail(
  email: string,
  password: string,
  fullName?: string,
): Promise<{ needsEmailConfirmation: boolean }> {
  if (!supabase) {
    throw new Error(
      'Supabase login is not configured yet. Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
    );
  }
  const trimmedName = (fullName || '').trim();
  const { data, error } = await supabase.auth.signUp({
    email: email.trim(),
    password,
    options: {
      emailRedirectTo: window.location.origin,
      ...(trimmedName ? { data: { full_name: trimmedName } } : {}),
    },
  });
  if (error) throw error;
  return {
    needsEmailConfirmation: Boolean(data.user && !data.session),
  };
}

export async function signOutSupabase(): Promise<void> {
  if (!supabase) return;
  await supabase.auth.signOut();
}
