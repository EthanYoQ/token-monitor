'use strict';

(function exposeProjectKey(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorProjectKey = api;
})(typeof window !== 'undefined' ? window : null, function createProjectKeyApi() {
  // NFC normalization allocates on every call, and the same project labels are
  // normalized on every publish.
  const labels = new Map();
  function normalizedLabel(value) {
    const text = String(value || '');
    let label = labels.get(text);
    if (label === undefined) {
      if (labels.size >= 4096) labels.clear();
      label = text.trim().normalize('NFC');
      labels.set(text, label);
    }
    return label;
  }

  function canonicalProjectKey(value) {
    const label = normalizedLabel(value);
    return label ? label.toLowerCase().normalize('NFC') : '';
  }

  function deterministicProjectLabel(left, right) {
    const a = normalizedLabel(left);
    const b = normalizedLabel(right);
    if (!a) return b;
    if (!b) return a;
    return a < b ? a : b;
  }

  return { canonicalProjectKey, deterministicProjectLabel, normalizedLabel };
});
