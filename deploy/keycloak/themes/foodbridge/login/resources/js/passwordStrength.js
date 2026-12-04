/* Live password strength meter and policy checklist for password creation/reset screens. */
(() => {
  const RULES = [
    {
      id: 'length',
      label: 'At least 12 characters',
      test: (value) => value.length >= 12,
    },
    {
      id: 'uppercase',
      label: 'At least 1 uppercase letter (A-Z)',
      test: (value) => /[A-Z]/.test(value),
    },
    {
      id: 'digit',
      label: 'At least 1 number (0-9)',
      test: (value) => /[0-9]/.test(value),
    },
    {
      id: 'special',
      label: 'At least 1 special character (!@#$...)',
      test: (value) => /[^A-Za-z0-9\s]/.test(value),
    },
  ];

  function evaluate(value) {
    const results = RULES.map((rule) => ({
      id: rule.id,
      label: rule.label,
      met: rule.test(value),
    }));
    const metCount = results.filter((item) => item.met).length;

    if (!value) {
      return { level: 'idle', label: 'Enter a strong password', score: 0, results };
    }
    if (metCount === RULES.length) {
      return { level: 'strong', label: 'Strong', score: 3, results };
    }
    if (metCount === RULES.length - 1) {
      return { level: 'good', label: 'Good', score: 2, results };
    }
    return { level: 'weak', label: 'Weak', score: 1, results };
  }

  function init() {
    const input =
      document.getElementById('password-new') ||
      document.querySelector('#kc-register-form #password');
    if (!input) {
      return;
    }

    const group = input.closest('.fb-password-group') || input;
    const wrapper = group.parentElement;
    if (!wrapper || wrapper.querySelector('.fb-password-strength')) {
      return;
    }

    const container = document.createElement('div');
    container.className = 'fb-password-strength';
    container.id = 'fb-password-strength';
    container.dataset.level = 'idle';

    const header = document.createElement('div');
    header.className = 'fb-password-strength__header';

    const title = document.createElement('span');
    title.className = 'fb-password-strength__title';
    title.textContent = 'Password strength';

    const badge = document.createElement('span');
    badge.className = 'fb-password-strength__badge';
    badge.setAttribute('aria-live', 'polite');

    header.append(title, badge);

    const bar = document.createElement('div');
    bar.className = 'fb-password-strength__bar';
    bar.setAttribute('role', 'meter');
    bar.setAttribute('aria-label', 'Password strength');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '3');
    bar.setAttribute('aria-valuenow', '0');

    const segments = [0, 1, 2].map(() => {
      const segment = document.createElement('span');
      segment.className = 'fb-password-strength__segment';
      bar.append(segment);
      return segment;
    });

    const list = document.createElement('ul');
    list.className = 'fb-password-rules';

    const ruleItems = new Map();
    RULES.forEach((rule) => {
      const li = document.createElement('li');
      li.className = 'fb-password-rules__item';
      li.dataset.rule = rule.id;
      li.dataset.met = 'false';

      const icon = document.createElement('span');
      icon.className = 'fb-password-rules__icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = '○';

      const text = document.createElement('span');
      text.textContent = rule.label;

      li.append(icon, text);
      list.append(li);
      ruleItems.set(rule.id, { li, icon });
    });

    container.append(header, bar, list);
    group.insertAdjacentElement('afterend', container);

    const describedBy = input.getAttribute('aria-describedby');
    input.setAttribute(
      'aria-describedby',
      describedBy ? `${describedBy} ${container.id}` : container.id,
    );

    const confirmInput = document.getElementById('password-confirm');
    let confirmHint = null;
    if (confirmInput) {
      const confirmGroup = confirmInput.closest('.fb-password-group') || confirmInput;
      confirmHint = document.createElement('span');
      confirmHint.className = 'fb-password-match';
      confirmHint.setAttribute('aria-live', 'polite');
      confirmHint.hidden = true;
      confirmGroup.insertAdjacentElement('afterend', confirmHint);
    }

    function updateConfirm() {
      if (!confirmInput || !confirmHint) {
        return;
      }
      if (!confirmInput.value) {
        confirmHint.hidden = true;
        confirmHint.textContent = '';
        confirmHint.dataset.state = '';
        return;
      }
      const matches = confirmInput.value === input.value;
      confirmHint.hidden = false;
      confirmHint.dataset.state = matches ? 'match' : 'mismatch';
      confirmHint.textContent = matches ? 'Passwords match' : 'Passwords do not match';
    }

    function update() {
      const state = evaluate(input.value);
      container.dataset.level = state.level;
      badge.textContent = state.label;
      bar.setAttribute('aria-valuenow', String(state.score));
      bar.setAttribute('aria-valuetext', state.label);

      segments.forEach((segment, index) => {
        segment.dataset.active = index < state.score ? 'true' : 'false';
      });

      state.results.forEach((result) => {
        const entry = ruleItems.get(result.id);
        if (!entry) {
          return;
        }
        entry.li.dataset.met = result.met ? 'true' : 'false';
        entry.icon.textContent = result.met ? '✓' : '○';
      });

      updateConfirm();
    }

    input.addEventListener('input', update);
    if (confirmInput) {
      confirmInput.addEventListener('input', updateConfirm);
    }
    update();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
