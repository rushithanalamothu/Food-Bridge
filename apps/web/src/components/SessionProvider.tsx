import { Button } from './Button';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { InMemoryWebStorage, UserManager, WebStorageStateStore } from 'oidc-client-ts';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { setAccessToken, setOrganization, getOrganization } from '../api/session';
import { getSession, getMemberships } from '../api/workflow';
import type { Actor, Role, MembershipRead } from '../api/generated/workflow';
import { Notice } from './Workspace';
import { WorkspaceWelcome } from './WorkspaceWelcome';

const env = import.meta.env;
const manager =
  env.VITE_OIDC_AUTHORITY && env.VITE_OIDC_CLIENT_ID
    ? new UserManager({
        authority: env.VITE_OIDC_AUTHORITY,
        client_id: env.VITE_OIDC_CLIENT_ID,
        redirect_uri: window.location.origin + '/auth/callback',
        response_type: 'code',
        scope: env.VITE_OIDC_SCOPE || 'openid profile',
        userStore: new WebStorageStateStore({ store: new InMemoryWebStorage() }),
        stateStore: new WebStorageStateStore({ store: window.sessionStorage }),
        automaticSilentRenew: false,
        loadUserInfo: false,
        extraQueryParams: env.VITE_OIDC_AUDIENCE ? { audience: env.VITE_OIDC_AUDIENCE } : undefined,
      })
    : undefined;
let callback: Promise<unknown> | undefined;
type SessionControls = {
  revision: number;
  actor: Actor | undefined;
  ready: boolean;
  serverLogin: boolean | undefined;
  registrationEnabled: boolean;
  accessMissing: boolean;
  error: string;
  org: string;
  setOrg: (value: string) => void;
  choices: MembershipRead[];
  select: boolean;
  setSelect: (updater: (value: boolean) => boolean) => void;
  signedIn: boolean;
  authRedirect: 'login' | 'register' | null;
  signingOut: boolean;
  resolvedScope: string;
  role: Role | undefined;
  welcome: boolean;
  signIn: (intent?: 'login' | 'register') => Promise<void>;
  signOut: () => Promise<void>;
  retryAccess: () => void;
  applyOrg: () => void;
};

const SessionContext = createContext<SessionControls>({
  revision: 0,
  actor: undefined,
  ready: false,
  serverLogin: undefined,
  registrationEnabled: false,
  accessMissing: false,
  error: '',
  org: '',
  setOrg: () => {},
  choices: [],
  select: false,
  setSelect: () => {},
  signedIn: false,
  authRedirect: null,
  signingOut: false,
  resolvedScope: '',
  role: undefined,
  welcome: false,
  signIn: async () => {},
  signOut: async () => {},
  retryAccess: () => {},
  applyOrg: () => {},
});
export const useSession = () => {
  const { revision, actor } = useContext(SessionContext);
  return { revision, actor };
};
export function routeRole(path: string): Role | undefined {
  if (path.startsWith('/donor')) return 'donor';
  if (path.startsWith('/recipient')) return 'recipient';
  if (path.startsWith('/driver')) return 'driver';
  if (path.startsWith('/operations')) return 'operator';
}
export function SessionProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const role = routeRole(location.pathname);
  const [revision, setRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [serverLogin, setServerLogin] = useState<boolean>();
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const [accessMissing, setAccessMissing] = useState(false);
  const [actor, setActor] = useState<Actor>();
  const [error, setError] = useState('');
  const [org, setOrg] = useState('');
  const [choices, setChoices] = useState<MembershipRead[]>([]);
  const [select, setSelect] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [authRedirect, setAuthRedirect] = useState<'login' | 'register' | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [resolvedScope, setResolvedScope] = useState('');
  useEffect(() => {
    const reset = () => setAuthRedirect(null);
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/v1/auth/session', { signal: controller.signal })
      .then(async (response) => {
        // Older gateways and standalone SDK installations retain their existing login flow.
        if (response.status === 404) return { login_enabled: false, authenticated: false };
        if (!response.ok) throw new Error('Session service unavailable');
        return response.json();
      })
      .then((session) => {
        if (controller.signal.aborted) return;
        setServerLogin(session.login_enabled === true);
        setRegistrationEnabled(session.registration_enabled === true);
        if (session.login_enabled) {
          setAccessToken();
          setSignedIn(session.authenticated === true);
          setReady(true);
        } else if (!manager) setReady(true);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setError('Could not check your session. Reload to reconnect.');
        // Fail closed: a session-service outage must not select a demo identity.
      });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (
      serverLogin === undefined ||
      location.pathname !== '/auth/callback' ||
      (!serverLogin && manager)
    )
      return;
    navigate('/', { replace: true });
    setError('Sign-in could not be completed. Please start again.');
  }, [serverLogin, location.pathname, navigate]);
  useEffect(() => {
    if (serverLogin !== false || !manager) return;
    const loaded = (user: { access_token: string }) => {
      setAccessToken(user.access_token);
      setSignedIn(true);
      setRevision((v) => v + 1);
    };
    const expired = () => {
      setAccessToken();
      setActor(undefined);
      setSignedIn(false);
      setError('Your session has expired. Sign in again to continue.');
      setRevision((v) => v + 1);
    };
    manager.events.addUserLoaded(loaded);
    manager.events.addAccessTokenExpired(expired);
    if (window.location.pathname === '/auth/callback') {
      callback ??= manager.signinRedirectCallback().then((user) => {
        if (!user || user.expired) throw new Error('Session expired');
        const state = user.state as { returnTo?: string } | undefined;
        setAccessToken(user.access_token);
        setSignedIn(true);
        setRevision((v) => v + 1);
        const target = state?.returnTo;
        navigate(target && routeRole(target) ? '/' + target.split('/')[1] : '/', {
          replace: true,
        });
      });
      // A full navigation would discard the memory-only token. Complete routing in this document.
      void callback
        .catch(() => {
          navigate('/', { replace: true });
          setError('Sign-in could not be completed. Please start again.');
        })
        .finally(() => setReady(true));
    } else setReady(true);
    return () => {
      manager.events.removeUserLoaded(loaded);
      manager.events.removeAccessTokenExpired(expired);
    };
  }, [serverLogin]);
  useEffect(() => {
    if (!ready || !role || (serverLogin && !signedIn)) {
      setActor(undefined);
      return;
    }
    const controller = new AbortController();
    setActor(undefined);
    setError('');
    setSelect(false);
    setAccessMissing(false);
    void getMemberships(role)
      .then((memberships) => {
        if (controller.signal.aborted) return;
        const options = memberships.filter((item) => item.role === role);
        setChoices(options);
        if (!options.length) {
          setAccessMissing(true);
          setOrg('');
          setOrganization();
          return;
        }
        const current = getOrganization();
        const next = options.some((item) => item.organization_id === current)
          ? current
          : options.length === 1
            ? options[0].organization_id
            : undefined;
        setOrg(next ?? '');
        if (next !== current) {
          setOrganization(next);
          setRevision((v) => v + 1);
          return;
        }
        return getSession(role, controller.signal);
      })
      .then((value) => {
        if (!controller.signal.aborted && value) setActor(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(e.message);
          if (serverLogin && e.status === 401) setSignedIn(false);
          setSelect(e.code === 'membership_selection_required');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setResolvedScope(`${role}:${revision}`);
      });
    return () => controller.abort();
  }, [ready, role, revision, serverLogin, signedIn]);
  async function signIn(intent: 'login' | 'register' = 'login') {
    setError('');
    setAuthRedirect(intent);
    try {
      if (serverLogin) {
        window.location.assign(
          '/api/v1/auth/login?return_to=' +
            encodeURIComponent(location.pathname) +
            '&intent=' +
            intent,
        );
        return;
      }
      await manager?.signinRedirect({
        state: { returnTo: location.pathname === '/auth/callback' ? '/' : location.pathname },
      });
    } catch {
      setAuthRedirect(null);
      setError('Could not open your organization’s sign-in page. Please retry.');
    }
  }
  async function signOut() {
    setSigningOut(true);
    setError('');
    try {
      if (serverLogin) {
        const response = await fetch('/api/v1/auth/logout', { method: 'POST' });
        if (!response.ok) throw new Error('logout_failed');
      } else await manager?.removeUser();
      setAccessToken();
      setOrganization();
      setSignedIn(false);
      setActor(undefined);
      setChoices([]);
      setRevision((v) => v + 1);
    } catch {
      setError('Sign-out could not be completed. Please retry.');
    } finally {
      setSigningOut(false);
    }
  }
  const welcome = ready && serverLogin === true && !signedIn && !!role;
  return (
    <SessionContext.Provider
      value={{
        revision,
        actor,
        ready,
        serverLogin,
        registrationEnabled,
        accessMissing,
        error,
        org,
        setOrg,
        choices,
        select,
        setSelect,
        signedIn,
        authRedirect,
        signingOut,
        resolvedScope,
        role,
        welcome,
        signIn,
        signOut,
        retryAccess: () => setRevision((value) => value + 1),
        applyOrg: () => {
          setOrganization(org);
          setRevision((v) => v + 1);
        },
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

export function HeaderAccountControls() {
  const {
    actor,
    choices,
    role,
    serverLogin,
    registrationEnabled,
    signedIn,
    welcome,
    authRedirect,
    signingOut,
    setSelect,
    signIn,
    signOut,
  } = useContext(SessionContext);
  const orgName = actor
    ? choices.find((choice) => choice.organization_id === actor.organization_id)?.organization_name
    : undefined;
  return (
    <div className="header-actions">
      {orgName && <span className="header-org">{orgName}</span>}
      {role && choices.length > 1 && (
        <Button variant="ghost" onClick={() => setSelect((v) => !v)}>
          Choose organization
        </Button>
      )}
      {(serverLogin || manager) && !signedIn && !welcome && (
        <Button
          busy={authRedirect === 'login'}
          disabled={authRedirect !== null}
          onClick={() => void signIn()}
        >
          Sign in
        </Button>
      )}
      {serverLogin && registrationEnabled && !signedIn && !welcome && (
        <Button
          variant="secondary"
          busy={authRedirect === 'register'}
          disabled={authRedirect !== null}
          onClick={() => void signIn('register')}
        >
          Create account
        </Button>
      )}
      {signedIn && (
        <Button variant="secondary" busy={signingOut} onClick={() => void signOut()}>
          Sign out
        </Button>
      )}
    </div>
  );
}

export function WorkspaceGate({ children }: { children: ReactNode }) {
  const {
    ready,
    serverLogin,
    registrationEnabled,
    accessMissing,
    error,
    org,
    setOrg,
    choices,
    select,
    signedIn,
    authRedirect,
    resolvedScope,
    role,
    revision,
    signIn,
    retryAccess,
    applyOrg,
  } = useContext(SessionContext);
  return (
    <>
      {select && (
        <form
          className="organization-form"
          onSubmit={(event) => {
            event.preventDefault();
            applyOrg();
          }}
        >
          <label htmlFor="organization">Organization</label>
          <select
            id="organization"
            value={org}
            onChange={(event) => setOrg(event.target.value)}
            required
          >
            <option value="">Choose your organization</option>
            {choices.map((item) => (
              <option key={item.organization_id} value={item.organization_id}>
                {item.organization_name}
              </option>
            ))}
          </select>
          <Button type="submit">Use organization</Button>
        </form>
      )}
      {error && (
        <Notice error>
          {error}
          {!manager &&
            !serverLogin &&
            ' Organization sign-in has not been configured for this installation.'}
        </Notice>
      )}
      {!ready || (role && (!serverLogin || signedIn) && resolvedScope !== `${role}:${revision}`) ? (
        <p role="status">Loading your workspace…</p>
      ) : serverLogin && !signedIn && role ? (
        <WorkspaceWelcome
          role={role}
          busy={authRedirect}
          signIn={() => void signIn()}
          register={registrationEnabled ? () => void signIn('register') : undefined}
        />
      ) : role && accessMissing ? (
        <section className="access-pending" aria-labelledby="access-title">
          <p className="eyebrow">Organization access</p>
          <h1 id="access-title">You’re signed in. Workspace access is next.</h1>
          <p>
            Your account does not have organization access to this workspace yet. Ask your
            FoodBridge coordinator to assign the appropriate role.
          </p>
          <p className="muted">
            Creating or verifying an account does not grant access to donations, recipient details
            or driver assignments.
          </p>
          <div className="actions">
            <Button onClick={retryAccess}>Check access again</Button>
            <Link className="fb-button fb-button--secondary" to="/">
              Back to home
            </Link>
          </div>
        </section>
      ) : (
        <div key={`${role}:${revision}`}>{children}</div>
      )}
    </>
  );
}
