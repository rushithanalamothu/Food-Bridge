import { Button } from './Button';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { InMemoryWebStorage, UserManager, WebStorageStateStore } from 'oidc-client-ts';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { setAccessToken, setOrganization, getOrganization } from '../api/session';
import { getSession, getMemberships } from '../api/workflow';
import type {
  AccountOrganizationRef,
  Actor,
  Role,
  MembershipRead,
  SessionMembership,
} from '../api/generated/workflow';
import { clearWorkspaceCache } from '../hooks/useWorkspace';
import { Notice } from './Workspace';
import { Avatar, WorkspaceIcon } from './WorkspaceIcon';
import { Building2, ChevronDown } from 'lucide-react';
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
  sessionMemberships: SessionMembership[];
  displayName: string | undefined;
  userId: string | undefined;
  accountOrganization: AccountOrganizationRef | undefined;
  platformAdmin: boolean;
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
  sessionMemberships: [],
  displayName: undefined,
  userId: undefined,
  accountOrganization: undefined,
  platformAdmin: false,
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
  const {
    revision,
    actor,
    ready,
    signedIn,
    serverLogin,
    registrationEnabled,
    sessionMemberships,
    displayName,
    userId,
    accountOrganization,
    platformAdmin,
    retryAccess,
    signIn,
  } = useContext(SessionContext);
  return {
    revision,
    actor,
    ready,
    signedIn,
    serverLogin,
    registrationEnabled,
    sessionMemberships,
    displayName,
    userId,
    accountOrganization,
    platformAdmin,
    retryAccess,
    signIn,
  };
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
  const [sessionRevision, setSessionRevision] = useState(0);
  const [ready, setReady] = useState(false);
  const [serverLogin, setServerLogin] = useState<boolean>();
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  const [accessMissing, setAccessMissing] = useState(false);
  const [actor, setActor] = useState<Actor>();
  const [error, setError] = useState('');
  const [org, setOrg] = useState('');
  const [choices, setChoices] = useState<MembershipRead[]>([]);
  const [sessionMemberships, setSessionMemberships] = useState<SessionMembership[]>([]);
  const [displayName, setDisplayName] = useState<string>();
  const [userId, setUserId] = useState<string>();
  const [accountOrganization, setAccountOrganization] = useState<AccountOrganizationRef>();
  const [platformAdmin, setPlatformAdmin] = useState(false);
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
        const nextMemberships: SessionMembership[] = Array.isArray(session.memberships)
          ? session.memberships
          : [];
        setServerLogin(session.login_enabled === true);
        setRegistrationEnabled(session.registration_enabled === true);
        setSessionMemberships((prev) =>
          JSON.stringify(prev) === JSON.stringify(nextMemberships) ? prev : nextMemberships,
        );
        setDisplayName(typeof session.display_name === 'string' ? session.display_name : undefined);
        setUserId(typeof session.user_id === 'string' ? session.user_id : undefined);
        const nextOrganization =
          session.organization && typeof session.organization.id === 'string'
            ? (session.organization as AccountOrganizationRef)
            : undefined;
        setAccountOrganization((prev) =>
          JSON.stringify(prev) === JSON.stringify(nextOrganization) ? prev : nextOrganization,
        );
        setPlatformAdmin(session.platform_admin === true);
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
  }, [sessionRevision]);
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
      clearWorkspaceCache();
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
  const knownRoleMemberships =
    serverLogin && signedIn && role ? sessionMemberships.filter((item) => item.role === role) : [];
  if (knownRoleMemberships.length === 1) {
    const singleOrg = knownRoleMemberships[0].organization_id;
    if (getOrganization() !== singleOrg) {
      setOrganization(singleOrg);
    }
  }
  useEffect(() => {
    if (!ready || !role || (serverLogin && !signedIn)) {
      setActor(undefined);
      return;
    }
    const controller = new AbortController();
    setError('');
    setSelect(false);
    const knownOptions = serverLogin ? sessionMemberships.filter((item) => item.role === role) : [];
    if (knownOptions.length === 1) {
      const targetOrg = knownOptions[0].organization_id;
      setAccessMissing(false);
      setChoices(
        knownOptions.map((item) => ({
          user_id: actor?.user_id ?? '',
          organization_id: item.organization_id,
          organization_name: item.organization_name,
          role: item.role,
        })),
      );
      setOrg(targetOrg);
      setOrganization(targetOrg);
      setResolvedScope(`${role}:${revision}`);
      void getSession(role, controller.signal)
        .then((value) => {
          if (!controller.signal.aborted && value) setActor(value);
        })
        .catch((e) => {
          if (!controller.signal.aborted) {
            if (e.status === 401) setSignedIn(false);
            else if (e.status === 403) setAccessMissing(true);
            else setError(e.message);
            setSelect(e.code === 'membership_selection_required');
          }
        });
      return () => controller.abort();
    }
    setActor(undefined);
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
        setAccessMissing(false);
        const current = getOrganization();
        const next = options.some((item) => item.organization_id === current)
          ? current
          : options.length === 1
            ? options[0].organization_id
            : undefined;
        setOrg(next ?? '');
        if (next !== current) {
          setOrganization(next);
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
  }, [ready, role, revision, serverLogin, signedIn, sessionMemberships]);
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
      clearWorkspaceCache();
      setAccessToken();
      setOrganization();
      setSignedIn(false);
      setActor(undefined);
      setChoices([]);
      setSessionMemberships([]);
      setDisplayName(undefined);
      setUserId(undefined);
      setAccountOrganization(undefined);
      setPlatformAdmin(false);
      setSessionRevision((v) => v + 1);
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
        sessionMemberships,
        displayName,
        userId,
        accountOrganization,
        platformAdmin,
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
        retryAccess: () => {
          setSessionRevision((value) => value + 1);
          setRevision((value) => value + 1);
        },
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

export function WorkspaceNav() {
  const { serverLogin, signedIn, sessionMemberships, platformAdmin } = useContext(SessionContext);
  const allWorkspaces: { path: string; label: string; icon: string; role: Role }[] = [
    { path: 'donor', label: 'Donor', icon: 'donor', role: 'donor' },
    { path: 'recipient', label: 'Receiver', icon: 'recipient', role: 'recipient' },
    { path: 'driver', label: 'Driver', icon: 'driver', role: 'driver' },
    { path: 'operations', label: 'Operations', icon: 'operator', role: 'operator' },
  ];
  const grantedRoles = new Set(sessionMemberships.map((item) => item.role));
  const signedInWithServer = Boolean(serverLogin && signedIn);
  // A platform administrator manages accounts; they see only the workspaces they were granted.
  const visibleWorkspaces = signedInWithServer
    ? grantedRoles.size > 0 || platformAdmin
      ? allWorkspaces.filter((item) => grantedRoles.has(item.role))
      : allWorkspaces.filter((item) => item.role !== 'operator')
    : allWorkspaces;
  // The login-free local demo has no accounts; its seeded operator acts as administrator.
  const showAdmin = signedInWithServer ? platformAdmin : serverLogin === false && !manager;

  return (
    <nav className="workspace-nav" aria-label="Workspace">
      {serverLogin && signedIn && (
        <NavLink to="/" end>
          <WorkspaceIcon name="home" />
          Dashboard
        </NavLink>
      )}
      {visibleWorkspaces.map((item) => (
        <NavLink key={item.path} to={'/' + item.path}>
          <WorkspaceIcon name={item.icon} />
          {item.label}
        </NavLink>
      ))}
      {showAdmin && (
        <NavLink to="/admin">
          <WorkspaceIcon name="admin" />
          Admin
        </NavLink>
      )}
    </nav>
  );
}

export function HeaderAccountControls() {
  const {
    actor,
    accountOrganization,
    choices,
    sessionMemberships,
    role,
    serverLogin,
    registrationEnabled,
    signedIn,
    welcome,
    authRedirect,
    signingOut,
    select,
    setSelect,
    signIn,
    signOut,
    displayName,
  } = useContext(SessionContext);
  const matchingSessionOrg = role ? sessionMemberships.filter((item) => item.role === role) : [];
  const orgName =
    (actor
      ? choices.find((choice) => choice.organization_id === actor.organization_id)
          ?.organization_name
      : undefined) ??
    (matchingSessionOrg.length === 1 ? matchingSessionOrg[0].organization_name : undefined) ??
    (signedIn ? accountOrganization?.name : undefined);
  return (
    <div className="header-actions">
      {role && choices.length > 1 ? (
        // One control for "which organization" keeps the header from crowding the workspace nav.
        <Button
          variant="secondary"
          className="header-org-switch"
          aria-expanded={select}
          title={orgName ? `Choose organization (current: ${orgName})` : undefined}
          onClick={() => setSelect((v) => !v)}
        >
          <Building2 size={15} aria-hidden="true" />
          {orgName ? (
            <>
              <span className="sr-only">Choose organization: </span>
              <span className="header-org-name">{orgName}</span>
            </>
          ) : (
            <span className="header-org-name">Choose organization</span>
          )}
          <ChevronDown size={15} aria-hidden="true" />
        </Button>
      ) : (
        orgName && (
          <span className="header-org">
            <Building2 size={15} aria-hidden="true" />
            {orgName}
          </span>
        )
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
        <>
          {displayName && (
            <span title={displayName}>
              <Avatar name={displayName} />
            </span>
          )}
          <Button variant="secondary" busy={signingOut} onClick={() => void signOut()}>
            Sign out
          </Button>
        </>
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
    sessionMemberships,
    select,
    signedIn,
    authRedirect,
    resolvedScope,
    role,
    revision,
    signIn,
    retryAccess,
    applyOrg,
    accountOrganization,
  } = useContext(SessionContext);
  const preResolved =
    Boolean(role) &&
    serverLogin === true &&
    signedIn &&
    sessionMemberships.filter((item) => item.role === role).length === 1;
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
      {!ready ||
      (role &&
        (!serverLogin || signedIn) &&
        !preResolved &&
        resolvedScope !== `${role}:${revision}`) ? (
        <p role="status" className="loading-status">
          Loading your workspace…
        </p>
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
          {serverLogin && signedIn && !accountOrganization ? (
            <p>
              First tell us which organization you’re with on your dashboard. A FoodBridge
              administrator then assigns your workspace role there.
            </p>
          ) : (
            <p>
              Your account does not have organization access to this workspace yet. Ask your
              FoodBridge coordinator to assign the appropriate role.
            </p>
          )}
          <p className="muted">
            Creating or verifying an account does not grant access to donations, recipient details
            or driver assignments.
          </p>
          <div className="actions">
            <Button onClick={retryAccess}>Check access again</Button>
            <Link className="fb-button fb-button--secondary" to="/">
              {serverLogin && signedIn && !accountOrganization
                ? 'Choose your organization'
                : 'Back to home'}
            </Link>
          </div>
        </section>
      ) : (
        <div key={`${role}:${revision}`}>{children}</div>
      )}
    </>
  );
}
