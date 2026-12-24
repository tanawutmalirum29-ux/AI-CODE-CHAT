// Keep the previous storage envelope so private model selections and historical records are not lost. No visitor or invitation service exists.
export function createLegacyStudioSettings() {
  return { version: 1, config: { enabled: false, providerId: '', model: '', moderationProviderId: '', modes: {
    image: { providerId: '', model: '' }, video: { providerId: '', model: '' }, swap: { providerId: '', model: '' }
  } }, invites: {}, visitors: {} };
}

export function normalizeLegacyStudioSettings(value) {
  const state = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const oldConfig = state.config && typeof state.config === 'object' && !Array.isArray(state.config) ? state.config : {};
  const oldModes = oldConfig.modes && typeof oldConfig.modes === 'object' && !Array.isArray(oldConfig.modes) ? oldConfig.modes : {};
  const mode = (name, fallback = {}) => {
    const raw = oldModes[name] && typeof oldModes[name] === 'object' ? oldModes[name] : fallback;
    return { providerId: String(raw.providerId || '').slice(0, 80), model: String(raw.model || '').slice(0, 160) };
  };
  const image = mode('image', oldConfig);
  const modes = { image, video: mode('video'), swap: mode('swap') };
  return {
    ...state, version: 1,
    config: {
      enabled: false, providerId: image.providerId, model: image.model,
      moderationProviderId: String(oldConfig.moderationProviderId || image.providerId || '').slice(0, 80), modes
    },
    invites: state.invites && typeof state.invites === 'object' && !Array.isArray(state.invites) ? state.invites : {},
    visitors: state.visitors && typeof state.visitors === 'object' && !Array.isArray(state.visitors) ? state.visitors : {}
  };
}

