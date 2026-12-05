'use strict';

const { filterReasonixSyntheticSessions } = require('../providers/reasonix/sessionGuard');
const { pickRecentUsageActivity } = require('../trayText');

// The all-time session map is most of a summary: every retained archive
// session lands in it, so on a long archive it runs to tens of thousands of
// entries, while each tick changes only a handful. The usage worker keeps that
// map and sends the owner the summary without it. Every all-time total is
// already computed from the full map before this runs, so only the list moves.
//
// `detachedSessions.token` names the map this summary was built with. Main
// fetches it by that token for the two readers that need the whole list (the
// renderer's all-time view and the exporter); a token the worker has moved past
// answers null, as an evicted renderer snapshot does. `recent` carries the one
// session the tray's recent-provider pick would choose from the full map, so
// that pick stays exact without the list.

function recentAllTimeSessions(sessions) {
  const activity = pickRecentUsageActivity({ periods: { allTime: { sessions } } });
  if (!activity) return {};
  for (const [key, session] of Object.entries(sessions)) {
    const picked = pickRecentUsageActivity({ periods: { allTime: { sessions: { [key]: session } } } });
    if (picked && picked.provider === activity.provider && picked.timestampMs === activity.timestampMs) {
      return { [key]: session };
    }
  }
  return {};
}

// Returns the summary to send and the map it leaves behind, or null when the
// summary carries no all-time session map. The summary passed in is not
// modified: the collector may still hold it.
function detachAllTimeSessions(summary, token) {
  const allTime = summary?.allTime;
  if (!allTime || typeof allTime !== 'object' || !allTime.sessions || typeof allTime.sessions !== 'object') return null;
  // DeviceState filters these out of every period it receives; the map it will
  // never see has to be filtered here instead.
  const sessions = filterReasonixSyntheticSessions(allTime.sessions);
  return {
    sessions,
    summary: {
      ...summary,
      allTime: {
        ...allTime,
        sessions: {},
        detachedSessions: { token, recent: recentAllTimeSessions(sessions) }
      }
    }
  };
}

function detachedSessionsToken(record) {
  const token = record?.allTime?.detachedSessions?.token;
  return typeof token === 'string' && token ? token : null;
}

// The record as the tray's recent-provider pick should read it: the detached
// summary's own recent session stands in for the all-time map it left behind.
function withRecentAllTimeSessions(allTime) {
  const recent = allTime?.detachedSessions?.recent;
  return recent ? { ...allTime, sessions: recent } : allTime;
}

// The record with its all-time map restored, as the worker built it.
function withAttachedAllTimeSessions(record, sessions) {
  const { detachedSessions: _detached, ...allTime } = record.allTime;
  return { ...record, allTime: { ...allTime, sessions } };
}

module.exports = {
  detachAllTimeSessions,
  detachedSessionsToken,
  withAttachedAllTimeSessions,
  withRecentAllTimeSessions
};
