/*
 * Logic shared by the browser client and the Node server, so the score a
 * coordinator sees is computed the same way everywhere.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FieldlineShared = api;
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CATEGORIES = ['medical', 'water', 'rescue', 'shelter', 'infrastructure', 'other'];
  const SEVERITIES = ['critical', 'urgent', 'routine'];
  const STATUSES = ['open', 'acknowledged', 'assigned', 'resolved'];
  const TEAMS = ['Northbank crew', 'East shelter team', 'Rapid medical unit', 'Boat rescue unit', 'Water & sanitation team'];

  // Weights add up to 100, so the score reads as "points out of 100".
  const WEIGHTS = { urgency: 55, people: 25, age: 20 };
  const URGENCY_FACTOR = { critical: 1, urgent: 0.6, routine: 0.25 };
  const PEOPLE_SATURATION = 100; // 100+ people affected earns the full people weight
  const AGE_SATURATION_MIN = 120; // waiting 2h+ earns the full age weight
  const STALE_MINUTES_DEFAULT = 30;

  function clamp01(n) { return Math.max(0, Math.min(1, n)); }

  /**
   * Explainable priority score (0–100).
   *   urgency × 55  +  log-scaled people affected × 25  +  time waiting × 20
   * Age is measured from the moment the report was captured in the field,
   * not when it reached the server, so a report that sat in an outbox for an
   * hour does not arrive looking "fresh".
   */
  function priority(report, now) {
    const at = typeof now === 'number' ? now : Date.now();
    const urgencyF = URGENCY_FACTOR[report.severity] != null ? URGENCY_FACTOR[report.severity] : URGENCY_FACTOR.routine;
    const people = Math.max(0, Number(report.peopleAffected) || 0);
    const peopleF = clamp01(Math.log10(1 + people) / Math.log10(1 + PEOPLE_SATURATION));
    const end = report.status === 'resolved' && report.updatedAt ? Number(report.updatedAt) : at;
    const ageMin = Math.max(0, (end - Number(report.createdAt || at)) / 60000);
    const ageF = clamp01(ageMin / AGE_SATURATION_MIN);
    const factors = [
      { key: 'urgency', label: 'Urgency', weight: WEIGHTS.urgency, points: urgencyF * WEIGHTS.urgency, detail: report.severity || 'routine' },
      { key: 'people', label: 'People affected', weight: WEIGHTS.people, points: peopleF * WEIGHTS.people, detail: people + (people === 1 ? ' person' : ' people') },
      { key: 'age', label: 'Time waiting', weight: WEIGHTS.age, points: ageF * WEIGHTS.age, detail: Math.round(ageMin) + ' min since capture' }
    ];
    const score = Math.round(factors.reduce(function (sum, f) { return sum + f.points; }, 0));
    factors.forEach(function (f) { f.points = Math.round(f.points * 10) / 10; });
    return { score: score, band: score >= 60 ? 'P1' : score >= 35 ? 'P2' : 'P3', factors: factors };
  }

  /** Why a report belongs on the "needs attention" list (empty array = it doesn't). */
  function attentionReasons(report, now, staleMinutes) {
    if (report.status === 'resolved') return [];
    const at = typeof now === 'number' ? now : Date.now();
    const staleMs = (staleMinutes || STALE_MINUTES_DEFAULT) * 60000;
    const reasons = [];
    if (!report.assignee) reasons.push('unassigned');
    const last = Number(report.updatedAt || report.receivedAt || report.createdAt || at);
    if (at - last > staleMs) reasons.push('stale');
    return reasons;
  }

  /** Fields covered by the device signature, in a fixed order. */
  const SIGNED_FIELDS = ['id', 'deviceId', 'deviceSeq', 'category', 'severity', 'summary', 'peopleAffected', 'location', 'lat', 'lng', 'locationSource', 'reporter', 'createdAt'];
  function canonicalPayload(report) {
    return JSON.stringify(SIGNED_FIELDS.map(function (key) { return report[key] === undefined ? null : report[key]; }));
  }

  function haversineMeters(aLat, aLng, bLat, bLng) {
    const toRad = Math.PI / 180;
    const dLat = (bLat - aLat) * toRad;
    const dLng = (bLng - aLng) * toRad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * toRad) * Math.cos(bLat * toRad) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
  }

  return {
    CATEGORIES: CATEGORIES,
    SEVERITIES: SEVERITIES,
    STATUSES: STATUSES,
    TEAMS: TEAMS,
    WEIGHTS: WEIGHTS,
    STALE_MINUTES_DEFAULT: STALE_MINUTES_DEFAULT,
    SIGNED_FIELDS: SIGNED_FIELDS,
    priority: priority,
    attentionReasons: attentionReasons,
    canonicalPayload: canonicalPayload,
    haversineMeters: haversineMeters
  };
}));
