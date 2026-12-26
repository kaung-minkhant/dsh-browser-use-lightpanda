window.__ModuleLoader__.load({
  id: '@local/dsh-browser-use-lightpanda',
  factory(require) {
    'use strict';

    const React = require('react');
    const { Button, Input } = require('@deepseek-ai/dsh-client-ui-primitives');
    const h = React.createElement;
    const ENTRY_ID = 'browser-use-lightpanda';
    const PACKAGE_NAME = '@local/dsh-browser-use-lightpanda';
    const FIELD = 'endpoint';

    const formStyle = { display: 'grid', gap: 20, maxWidth: 640, minWidth: 0 };
    const fieldStyle = { display: 'grid', gap: 8 };
    const hintStyle = { color: 'var(--dsw-alias-label-secondary)', fontSize: 13, margin: 0 };
    const rowStyle = { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' };
    const ENDPOINT_PATTERN = /^https?:\/\/[^\s/]+(:\d+)?$/;

    function SettingsPage({ store }) {
      const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
      const [draft, setDraft] = React.useState('');
      const [phase, setPhase] = React.useState('loading');
      const [message, setMessage] = React.useState('');
      const mounted = React.useRef(false);
      const busy = React.useRef(false);
      const lastValueRef = React.useRef(Symbol('unset'));

      const savedValue = snapshot.status === 'ready' && snapshot.value && typeof snapshot.value.endpoint === 'string'
        ? snapshot.value.endpoint : undefined;

      // Sync draft from the saved value whenever it changes externally.
      React.useEffect(() => {
        if (snapshot.status === 'ready' && savedValue !== lastValueRef.current) {
          lastValueRef.current = savedValue;
          if (!busy.current) setDraft(savedValue ?? '');
        }
      }, [snapshot.status, savedValue]);

      React.useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
      }, []);

      // Do not gate focusability on the snapshot status: with no default,
      // an unset endpoint makes the Host omit this namespace from the
      // settings mirror (status 'unavailable' or stuck 'loading'), which
      // would leave the field permanently disabled. Only block while a
      // save is in flight.
      const disabled = phase === 'saving';
      const dirty = !disabled && draft.trim() !== (savedValue ?? '');
      const valid = ENDPOINT_PATTERN.test(draft);

      const save = async (event) => {
        event.preventDefault();
        if (!dirty || !valid || busy.current) return;
        busy.current = true;
        setPhase('saving');
        setMessage('');
        try {
          const accepted = await store.mutate([{ op: 'set', path: [FIELD], value: draft.trim() }]);
          if (!mounted.current) return;
          if (!accepted) {
            setPhase('failed');
            setMessage('The settings changed or the save was refused. Reload the page before trying again.');
            return;
          }
          setPhase('ready');
          setMessage('Saved. The plugin restarts with the new endpoint.');
        } catch {
          if (!mounted.current) return;
          setPhase('failed');
          setMessage('Could not confirm the save. Reload the page to check before trying again.');
        } finally {
          busy.current = false;
        }
      };

      return h('form', { style: formStyle, onSubmit: save },
        h('div', { style: fieldStyle },
          h('label', { htmlFor: 'browser-use-lightpanda-endpoint' }, 'Lightpanda CDP endpoint'),
          h(Input, {
            id: 'browser-use-lightpanda-endpoint', type: 'url', value: draft ?? '', disabled,
            spellCheck: false,
            placeholder: 'http://10.43.218.223:9222',
            onChange: (event) => { setDraft(event.target.value); setMessage(''); },
          }),
          h('p', { style: hintStyle }, 'CDP URL of the self-hosted Lightpanda instance (host:port, no path). Sessions connect to it directly; DSH does not start Lightpanda.')),
        h('div', { style: rowStyle },
          h(Button, { type: 'submit', disabled: !dirty || disabled || !valid }, 'Save changes')),
        !valid && dirty && h('p', { style: hintStyle, role: 'status' }, 'Enter a URL like http://10.43.218.223:9222 (http or https, host:port, no path).'),
        message && h('p', { style: hintStyle, role: 'status' }, message));
    }

    return {
      name: 'browser-use-lightpanda-settings',
      inject: ['slots', 'remote', 'remote.settings', 'configForms'],
      apply(ctx) {
        const controller = ctx.configForms.get(ENTRY_ID);
        const store = {
          subscribe: (listener) => controller.subscribe(listener),
          getSnapshot: () => controller.getSnapshot(),
          mutate: (ops, revision) => controller.mutate(ops, revision),
        };
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
        }, () => h(SettingsPage, { store })));
      },
    };
  },
});
