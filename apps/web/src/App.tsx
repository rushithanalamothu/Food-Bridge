import { useEffect, useRef } from 'react';
import { Link, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import {
  HeaderAccountControls,
  SessionProvider,
  WorkspaceGate,
  WorkspaceNav,
} from './components/SessionProvider';
import { DonorPage } from './features/donor/DonorPage';
import { RecipientPage } from './features/recipient/RecipientPage';
import { DriverPage } from './features/driver/DriverPage';
import { HomePage } from './features/home/HomePage';
import { OperationsPage } from './features/operations/OperationsPage';
import { AdminPage } from './features/admin/AdminPage';
import { BrandMark } from './components/WorkspaceIcon';

export function App() {
  const { pathname } = useLocation();
  const previousPath = useRef(pathname);
  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    document.getElementById('content')?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [pathname]);
  return (
    <SessionProvider>
      <div className="app-shell">
        <a className="skip-link" href="#content">
          Skip to content
        </a>
        <header className="app-header">
          <NavLink to="/" className="wordmark" aria-label="FoodBridge home">
            <BrandMark size={34} />
            foodbridge
          </NavLink>
          <WorkspaceNav />
          <HeaderAccountControls />
        </header>
        <main id="content" tabIndex={-1}>
          <WorkspaceGate>
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/auth/callback" element={<p role="status">Completing sign-in…</p>} />
              <Route
                path="/auth/error"
                element={
                  <section className="access-pending">
                    <p className="eyebrow">Account access</p>
                    <h1>Let’s start sign-in again.</h1>
                    <p>
                      We couldn’t complete that sign-in. The link may have expired, already been
                      used, or been opened in a different browser.
                    </p>
                    <p>
                      Your verification or password change may still be complete. Start a fresh
                      sign-in to continue.
                    </p>
                    <div className="actions">
                      <Link className="fb-button fb-button--large" to="/donor">
                        Return to sign in
                      </Link>
                      <Link className="fb-button fb-button--secondary fb-button--large" to="/">
                        Back to home
                      </Link>
                    </div>
                  </section>
                }
              />
              <Route path="/donor/*" element={<DonorPage />} />
              <Route path="/recipient/*" element={<RecipientPage />} />
              <Route path="/driver/*" element={<DriverPage />} />
              <Route path="/operations/*" element={<OperationsPage />} />
              <Route path="/admin/*" element={<AdminPage />} />
              <Route
                path="*"
                element={
                  <section className="access-pending">
                    <p className="eyebrow">Not found</p>
                    <h1>Page not found</h1>
                    <p>The page you’re looking for doesn’t exist or may have moved.</p>
                    <div className="actions">
                      <Link className="fb-button fb-button--large" to="/">
                        Back to home
                      </Link>
                    </div>
                  </section>
                }
              />
            </Routes>
          </WorkspaceGate>
        </main>
      </div>
    </SessionProvider>
  );
}
