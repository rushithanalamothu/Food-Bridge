import { Button } from './Button';
import type { Role } from '../api/generated/workflow';
import { CircleCheck } from 'lucide-react';
import heroArt from '../assets/auth-hero.jpg';
import { WorkspaceIcon } from './WorkspaceIcon';

const workspaces = {
  donor: {
    name: 'Donor',
    title: 'Something good starts with what you share.',
    description:
      'Give surplus food a place to go. Share what’s available, connect with a receiving organization, and follow every handoff.',
    tasks: ['Describe your surplus', 'Confirm the details', 'Follow its journey'],
  },
  recipient: {
    name: 'Receiver',
    title: 'More good food. More people around the table.',
    description:
      'Find the donations that work for your organization. Review offers, keep your receiving preferences up to date, and coordinate each delivery.',
    tasks: ['Review donation offers', 'Manage receiving preferences', 'Coordinate deliveries'],
  },
  driver: {
    name: 'Driver',
    title: 'You make the connection that matters.',
    description:
      'Help good food get where it’s needed. See your assignments, review handling details, and keep each pickup and delivery moving.',
    tasks: ['Review your assignments', 'Confirm each pickup', 'Complete the handoff'],
  },
  operator: {
    name: 'Operations',
    title: 'A clearer view of every shared meal.',
    description:
      'Bring the whole journey together. Follow donations, review decisions, and help your organization keep every handoff on track.',
    tasks: [
      'Follow donation progress',
      'Review the decision history',
      'Resolve workflow exceptions',
    ],
  },
};

export function WorkspaceWelcome({
  role,
  busy = null,
  signIn,
  register,
}: {
  role: Role;
  busy?: 'login' | 'register' | null;
  signIn: () => void;
  register?: () => void;
}) {
  const workspace = workspaces[role];
  return (
    <section className="workspace-welcome" aria-labelledby="welcome-title">
      <div className="welcome-copy">
        <p className="welcome-label">
          <WorkspaceIcon name={role} />
          {workspace.name} workspace
        </p>
        <h1 id="welcome-title">{workspace.title}</h1>
        <p className="welcome-description">{workspace.description}</p>
        <div className="actions">
          <Button
            size="large"
            className="welcome-sign-in"
            busy={busy === 'login'}
            disabled={busy !== null}
            onClick={signIn}
          >
            Sign in
          </Button>
          {register && (
            <Button
              size="large"
              variant="secondary"
              busy={busy === 'register'}
              disabled={busy !== null}
              onClick={register}
            >
              Create account
            </Button>
          )}
        </div>
        <p className="welcome-access">Sign in to access your organization’s workspace.</p>
        <ul className="welcome-tasks">
          {workspace.tasks.map((task) => (
            <li key={task}>
              <CircleCheck size={18} aria-hidden="true" />
              {task}
            </li>
          ))}
        </ul>
      </div>
      <div className="welcome-art" aria-hidden="true">
        <span className="art-caption">A LITTLE SURPLUS. A LOT OF POSSIBILITY.</span>
        <img src={heroArt} alt="" />
        <div>
          <p className="art-quote">
            Less food wasted.
            <br />
            <em>More community nourished.</em>
          </p>
          <div className="art-journey">
            <span>Kitchens send</span>
            <span>Organizations accept</span>
            <span>Volunteers deliver</span>
          </div>
        </div>
      </div>
    </section>
  );
}
