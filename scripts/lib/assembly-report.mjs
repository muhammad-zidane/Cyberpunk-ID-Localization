/**
 * Generates an audit-ready Markdown report from a Milestone 4C AssemblyManifest.
 * Explicitly distinguishes dry-run plans from completed archive builds.
 */
export function buildAssemblyMarkdownReport(manifest, { warnings = [], roundTripDetails = null } = {}) {
  const isDryRun = manifest.mode === 'dry_run';
  const lines = [];

  lines.push('# Cyberpunk 2077 Localization — Translation Assembly Report');
  lines.push('');
  if (isDryRun) {
    lines.push('> **DRY-RUN PLAN ONLY — NO ARCHIVES BUILT OR PUBLISHED**');
    lines.push('');
  }
  lines.push(`- **Build ID:** \`${manifest.buildId}\``);
  lines.push(`- **Mode:** \`${manifest.mode}\``);
  lines.push(`- **Status:** \`${manifest.status}\``);
  lines.push(`- **Policy:** \`${manifest.policy}\``);
  lines.push(`- **Archive Mode:** \`${manifest.archiveMode}\``);
  lines.push(`- **Glossary Version:** \`${manifest.glossaryVersion}\``);
  lines.push(`- **Text Baseline SHA-256:** \`${manifest.sourceBaselineSha256?.textBaselineSha256 ?? 'n/a'}\``);
  lines.push(`- **Assembly Input SHA-256:** \`${manifest.assemblyInputSha256}\``);
  lines.push(`- **Resolved Edits SHA-256:** \`${manifest.resolvedEditsSha256}\``);
  lines.push('');

  const ue = manifest.counts.uniqueEntries;
  const fsCounts = manifest.counts.fieldSlots;
  lines.push('## 1. Unique Entries vs Field Slots');
  lines.push('');
  lines.push('| Metric Scope | Total | With Edits / Resolved | DNT (Evaluated / Blocked / No-Op) | Keep English (Human) | Unchanged / Excluded |');
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: |');
  lines.push(
    `| **Unique Entries** | ${ue.totalActive} | ${ue.withEdits} | ${ue.dntEvaluated} eval / ${ue.dntBlocked} blocked | - | ${ue.unchangedOrExcluded} |`
  );
  lines.push(
    `| **Field Slots** | ${fsCounts.totalNonEmpty} | ${fsCounts.resolvedEdits} | ${fsCounts.dntNoOp} no-op | ${fsCounts.humanKeepEnglish} | ${fsCounts.unchangedOrExcluded} |`
  );
  lines.push('');

  const dnt = manifest.counts.dntDecisions;
  const dntAudit = manifest.dntAudit;
  lines.push('## 2. DNT Hard Guard Audit');
  lines.push('');
  lines.push(`- **Evaluated:** \`${dntAudit.evaluated}\` (\`${dntAudit.policyMode}\`)`);
  lines.push(`- **Evaluated Entry Keys Digest (SHA-256):** \`${dntAudit.evaluatedEntryKeysDigestSha256}\``);
  lines.push(`- **Summary:** ${dntAudit.summaryNote}`);
  lines.push(
    `- **Counts:** evaluatedEntries=${dnt.evaluatedEntries}, evaluatedSlots=${dnt.evaluatedSlots}, blockedEntries=${dnt.blockedEntries}, blockedSlots=${dnt.blockedSlots}, explicitExceptionsUsedEntries=${dnt.explicitExceptionsUsedEntries}, explicitExceptionsUsedSlots=${dnt.explicitExceptionsUsedSlots}`
  );
  lines.push(
    `- **Suppressed Candidates:** humanOverrides=${dnt.suppressedHumanOverrides}, patches=${dnt.suppressedPatches}, tm=${dnt.suppressedTm}`
  );
  if (dntAudit.blockedCandidates.length > 0) {
    lines.push('');
    lines.push('### Suppressed DNT Candidates');
    for (const bc of dntAudit.blockedCandidates.slice(0, 50)) {
      lines.push(
        `- \`${bc.entryKey}.${bc.field}\` (${bc.secondaryKey ?? 'n/a'}): reason=\`${bc.reason}\`, human=${bc.suppressedHumanOverrideIds.length}, patches=${bc.suppressedPatchIds.length}, tm=${bc.suppressedTmIds.length}`
      );
    }
  }
  lines.push('');

  const rbs = manifest.counts.resolvedBySource;
  lines.push('## 3. Resolution Outcomes (Accepted, Skipped, & Excluded)');
  lines.push('');
  lines.push('| Outcome / Source | Count (Slots) |');
  lines.push('| :--- | ---: |');
  lines.push(`| Accepted: \`human_override\` | ${rbs.human_override} |`);
  lines.push(`| Accepted: \`patch_human_approved\` | ${rbs.patch_human_approved} |`);
  lines.push(`| Accepted: \`patch_qa_passed\` | ${rbs.patch_qa_passed} |`);
  lines.push(`| Accepted: \`tm_fallback\` | ${rbs.tm_fallback} |`);
  lines.push(`| Kept English: \`human_keep_english\` | ${fsCounts.humanKeepEnglish} |`);
  lines.push(`| Kept English: \`dnt_no_op\` | ${fsCounts.dntNoOp} |`);
  for (const [reason, count] of Object.entries(manifest.counts.excludedByReason ?? {}).sort()) {
    lines.push(`| Excluded/Skipped: \`${reason}\` | ${count} |`);
  }
  lines.push(`| Conflicts (` + '`conflictCount`' + `) | ${manifest.counts.conflictCount} |`);
  lines.push(`| Warnings (` + '`warningCount`' + `) | ${manifest.counts.warningCount} |`);
  lines.push('');

  if (warnings.length > 0) {
    lines.push('### Warnings');
    for (const w of warnings.slice(0, 50)) {
      lines.push(`- \`${w.code}\` on \`${w.entryKey ?? 'n/a'}.${w.field ?? ''}\`: ${w.message}`);
    }
    lines.push('');
  }

  lines.push('## 4. Archive Outputs');
  lines.push('');
  lines.push('| Target | Archive File | Changed Files | Edits | Size (Bytes) | SHA-256 | Path |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | :--- | :--- |');
  for (const ao of manifest.archiveOutputs) {
    lines.push(
      `| \`${ao.archiveTarget}\` | \`${ao.archiveFileName}\` | ${ao.fileCount} | ${ao.editCount} | ${ao.sizeBytes ?? '-'} | ${ao.sha256 ? `\`${ao.sha256.slice(0, 16)}...\`` : '-'} | \`${ao.plannedPath}\` |`
    );
  }
  lines.push('');

  lines.push('## 5. Round-Trip Verification');
  lines.push('');
  const rt = manifest.roundTripVerification;
  if (!rt) {
    lines.push('- **Status:** Not executed (dry-run plan only).');
  } else {
    lines.push(`- **Passed:** \`${rt.passed}\``);
    lines.push(`- **Mode:** \`${rt.mode}\``);
    lines.push(`- **Files Verified:** ${rt.totalFilesVerified} (numeric-hash \`.bin\`: ${roundTripDetails?.numericHashFilesVerified ?? 'n/a'})`);
    lines.push(`- **Control Payload Diffs:** ${rt.controlPayloadDiffs}`);
    lines.push(`- **Unexpected Control-vs-Edited Diffs:** ${rt.unexpectedControlVsEditedDiffs}`);
    lines.push(`- **Unexpected Payload Diffs (\`$.Data\`):** ${rt.unexpectedPayloadDiffs}`);
    lines.push(`- **Matched Edits:** ${rt.matchedEdits}`);
    lines.push(`- **Control Build Time:** ${rt.controlBuildMs} ms`);
    lines.push(`- **Round-Trip Verify Time:** ${rt.roundTripVerifyMs} ms`);
  }
  lines.push('');

  return lines.join('\n');
}
