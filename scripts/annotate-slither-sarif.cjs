#!/usr/bin/env node
'use strict';

/**
 * Post-process Slither's SARIF so GitHub code scanning surfaces a meaningful
 * severity for each finding.
 *
 * Slither 0.11.x emits `properties.security-severity` but (a) omits the
 * `security` tag that GitHub requires before it will classify a result as a
 * security finding, and (b) hardcodes every result's `level` to "warning".
 * Both are fixed here using the detector impact encoded in Slither's rule id
 * (`<impact>-<confidence>-<name>`):
 *
 *   impact  0 = High           -> level "error",   security-severity "8.0" (high)
 *           1 = Medium         -> level "warning", security-severity "4.0" (medium)
 *           2 = Low            -> level "note",    security-severity "3.0" (low)
 *           3/4 = Informational/Optimization -> level "note", no security severity
 *
 * GitHub maps security-severity: >=9.0 critical, 7.0-8.9 high, 4.0-6.9 medium,
 * 0.1-3.9 low; 0.0 or absent = no security severity.
 *
 * Usage: node scripts/annotate-slither-sarif.cjs [path]
 *        Defaults to ./slither-results.sarif and rewrites it in place.
 */

const fs = require('fs');
const path = require('path');

const IMPACT = {
  0: 'High',
  1: 'Medium',
  2: 'Low',
  3: 'Informational',
  4: 'Optimization',
};

// Only High/Medium/Low are surfaced as security findings.
const SECURITY_SEVERITY = { 0: '8.0', 1: '4.0', 2: '3.0' };
const LEVEL = { 0: 'error', 1: 'warning', 2: 'note', 3: 'note', 4: 'note' };

function impactFromRuleId(ruleId) {
  const first = String(ruleId).split('-')[0];
  const n = Number.parseInt(first, 10);
  return Object.prototype.hasOwnProperty.call(IMPACT, n) ? n : 3;
}

function main() {
  const target = process.argv[2] || 'slither-results.sarif';
  const file = path.resolve(target);

  if (!fs.existsSync(file)) {
    console.error(`[annotate-slither-sarif] ${file} not found; nothing to annotate.`);
    process.exit(0);
  }

  const sarif = JSON.parse(fs.readFileSync(file, 'utf8'));

  const runs = sarif && Array.isArray(sarif.runs) ? sarif.runs : [];
  if (runs.length === 0) {
    console.error('[annotate-slither-sarif] No SARIF runs found; leaving file unchanged.');
    process.exit(0);
  }

  const summary = { error: 0, warning: 0, note: 0, security: 0 };

  for (const run of runs) {
    const rules = (run.tool && run.tool.driver && run.tool.driver.rules) || [];

    // Map rule id -> impact, and annotate each rule.
    const ruleImpact = new Map();
    for (const rule of rules) {
      const impact = impactFromRuleId(rule.id);
      ruleImpact.set(rule.id, impact);

      const props = rule.properties || (rule.properties = {});

      if (Object.prototype.hasOwnProperty.call(SECURITY_SEVERITY, impact)) {
        props.tags = ['security'];
        props['security-severity'] = SECURITY_SEVERITY[impact];
        summary.security += 1;
      } else {
        // Informational / Optimization: not a security finding.
        delete props.tags;
        delete props['security-severity'];
      }
    }

    // Set each result's level from its rule's impact.
    for (const result of run.results || []) {
      const impact = ruleImpact.get(result.ruleId);
      if (impact === undefined) continue;
      result.level = LEVEL[impact];
      summary[result.level] += 1;
    }
  }

  fs.writeFileSync(file, `${JSON.stringify(sarif, null, 2)}\n`);

  console.log(
    `[annotate-slither-sarif] ${path.basename(file)}: ` +
      `${summary.security} security rule(s); results: ` +
      `error=${summary.error} warning=${summary.warning} note=${summary.note}`,
  );
}

main();
