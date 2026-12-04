import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../../components/Button';
import { useSession } from '../../components/SessionProvider';
import { AdminAuditPanel } from './AdminAuditPanel';
import { AdminOrganizationsPanel } from './AdminOrganizationsPanel';
import { AdminUsersPanel } from './AdminUsersPanel';
import { SystemHealthPanel } from './SystemHealthPanel';
import './admin.css';

type AdminTab = 'users' | 'organizations' | 'audit' | 'health';
const ADMIN_TABS: { id: AdminTab; label: string }[] = [
  { id: 'users', label: 'Users & Roles' },
  { id: 'organizations', label: 'Organizations' },
  { id: 'audit', label: 'Admin Audit Log' },
  { id: 'health', label: 'System Health' },
];
const isAdminTab = (value: string | null): value is AdminTab =>
  ADMIN_TABS.some((tab) => tab.id === value);

/**
 * Platform administration: who may use FoodBridge and in which roles. It belongs to the account,
 * not to an organization, so donors, receivers, drivers and organization operators never see it.
 * The API re-checks the account's administrator flag on every request.
 */
export function AdminPage() {
  const { serverLogin, signedIn, platformAdmin, signIn } = useSession();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const activeTab: AdminTab = isAdminTab(requestedTab) ? requestedTab : 'users';

  if (serverLogin && !signedIn) {
    return (
      <section className="access-pending" aria-labelledby="admin-signin-title">
        <p className="eyebrow">Platform administration</p>
        <h1 id="admin-signin-title">Sign in with your administrator account.</h1>
        <p>The admin console manages accounts, roles and organizations across FoodBridge.</p>
        <div className="actions">
          <Button onClick={() => void signIn()}>Sign in</Button>
        </div>
      </section>
    );
  }
  if (serverLogin && !platformAdmin) {
    return (
      <section className="access-pending" aria-labelledby="admin-denied-title">
        <p className="eyebrow">Platform administration</p>
        <h1 id="admin-denied-title">This area is for platform administrators.</h1>
        <p>
          Your account works in the workspaces your administrator assigned. Ask a FoodBridge
          administrator if you need a different role.
        </p>
        <div className="actions">
          <Link className="fb-button" to="/">
            Back to dashboard
          </Link>
        </div>
      </section>
    );
  }
  return (
    <section>
      <div className="page-heading">
        <div>
          <p className="eyebrow">Platform administration</p>
          <h1>Accounts, roles and organizations.</h1>
          <p>
            Decide which workspaces each account can use, manage organizations, review every
            administrative change and check platform health.
          </p>
        </div>
      </div>
      <div className="admin-tabs" role="tablist" aria-label="Admin console sections">
        {ADMIN_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`admin-tab${activeTab === tab.id ? ' is-active' : ''}`}
            onClick={() =>
              setSearchParams(tab.id === 'users' ? {} : { tab: tab.id }, { replace: true })
            }
          >
            {tab.label}
          </button>
        ))}
      </div>
      {activeTab === 'users' && <AdminUsersPanel />}
      {activeTab === 'organizations' && <AdminOrganizationsPanel />}
      {activeTab === 'audit' && <AdminAuditPanel />}
      {activeTab === 'health' && <SystemHealthPanel />}
    </section>
  );
}
