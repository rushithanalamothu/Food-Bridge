/* Immediate loading feedback on Keycloak form submissions (e.g., SMTP email sends). */
(() => {
  const FORM_MESSAGES = {
    'kc-register-form': {
      button: 'Sending verification email…',
      status: 'Sending verification email — this can take a few seconds.',
    },
    'kc-reset-password-form': {
      button: 'Sending reset link…',
      status: 'Sending password reset link — this can take a few seconds.',
    },
    'kc-passwd-update-form': {
      button: 'Saving password…',
      status: 'Updating your password…',
    },
    'kc-form-login': {
      button: 'Signing in…',
      status: 'Signing you in…',
    },
  };

  function createPendingRow(message) {
    const row = document.createElement('div');
    row.className = 'pending-feedback fb-auth-pending';
    row.setAttribute('role', 'status');
    row.setAttribute('aria-live', 'polite');

    const spinner = document.createElement('span');
    spinner.className = 'button-spinner';
    spinner.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.textContent = message;

    row.append(spinner, text);
    return row;
  }

  function resetAll() {
    document.querySelectorAll('form[data-fb-submitting="true"]').forEach((form) => {
      form.dataset.fbSubmitting = 'false';
      const btn = form.querySelector('.is-submitting');
      if (btn) {
        btn.classList.remove('is-submitting');
        btn.removeAttribute('aria-busy');
        if (btn.dataset.fbOriginalLabel) {
          if (btn.tagName === 'INPUT') {
            btn.value = btn.dataset.fbOriginalLabel;
          } else {
            btn.textContent = btn.dataset.fbOriginalLabel;
          }
        }
      }
      form.querySelectorAll('.fb-auth-pending').forEach((el) => el.remove());
    });
  }

  function initBrandHomeLink() {
    const wrapper = document.getElementById('kc-header-wrapper');
    if (!wrapper || wrapper.querySelector('a.fb-auth-brand-link')) {
      return;
    }
    const homeMeta =
      document.getElementById('fb-home-meta') || document.querySelector('.fb-auth-footer');
    const rawUrl = (homeMeta && homeMeta.dataset.homeUrl ? homeMeta.dataset.homeUrl : '').trim();
    const homeUrl = rawUrl || '/';

    const link = document.createElement('a');
    link.className = 'fb-auth-brand-link';
    link.href = homeUrl;
    link.setAttribute('aria-label', 'FoodBridge home');
    while (wrapper.firstChild) {
      link.append(wrapper.firstChild);
    }
    wrapper.append(link);
  }

  function init() {
    initBrandHomeLink();
    Object.entries(FORM_MESSAGES).forEach(([formId, labels]) => {
      const form = document.getElementById(formId);
      if (!form) {
        return;
      }

      form.addEventListener('submit', (event) => {
        if (form.dataset.fbSubmitting === 'true') {
          event.preventDefault();
          return;
        }
        form.dataset.fbSubmitting = 'true';

        const submitter =
          event.submitter || form.querySelector('input[type="submit"], button[type="submit"]');
        if (submitter) {
          const original = submitter.tagName === 'INPUT' ? submitter.value : submitter.textContent;
          submitter.dataset.fbOriginalLabel = original;
          submitter.classList.add('is-submitting');
          submitter.setAttribute('aria-busy', 'true');
          if (submitter.tagName === 'INPUT') {
            submitter.value = labels.button;
          } else {
            submitter.textContent = labels.button;
          }
        }

        const actions =
          form.querySelector('#kc-form-buttons') || (submitter ? submitter.parentElement : form);
        if (actions && !actions.querySelector('.fb-auth-pending')) {
          actions.append(createPendingRow(labels.status));
        }
      });
    });

    // Also give immediate feedback when clicking "Resend verification email".
    const resendLink = document.querySelector('#kc-info a.fb-button');
    if (resendLink) {
      resendLink.addEventListener('click', (event) => {
        if (resendLink.dataset.fbSubmitting === 'true') {
          event.preventDefault();
          return;
        }
        resendLink.dataset.fbSubmitting = 'true';
        resendLink.classList.add('is-submitting');
        resendLink.setAttribute('aria-busy', 'true');
        resendLink.textContent = 'Sending verification email…';
        const parent = resendLink.parentElement;
        if (parent && !parent.querySelector('.fb-auth-pending')) {
          resendLink.insertAdjacentElement(
            'afterend',
            createPendingRow('Sending verification email — this can take a few seconds.'),
          );
        }
      });
    }

    window.addEventListener('pageshow', resetAll);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
