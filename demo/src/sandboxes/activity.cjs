"use strict";

const { DatabaseSync } = require("node:sqlite");

// These statuses represent runnable work. A saved manual pause does not need a resident process.
const active = [
  ...["GenerationJob", "NovelWorkflowTask", "StyleExtractionTask", "ImageGenerationTask", "BookAnalysis"]
    .map(table => [table, "pendingManualRecovery = 0 AND status IN ('queued','running')"]),
  ["DirectorNextRunControl", "status IN ('queued','running')"],
  ["DirectorRunCommand", "status IN ('queued','leased','running')"],
  ["DirectorRuntimeCommand", "status IN ('queued','leased','running')"],
  ["DirectorRuntimeExecution", "status IN ('leased','running')"],
  ["AgentRun", "status IN ('queued','running')"],
  ["RagIndexJob", "status IN ('queued','running')"],
  ["NovelSideEffectJob", "status IN ('pending','queued','processing','running')"],
  ["ManuscriptRevisionProposal", "status = 'generating'"],
  ["ShortStoryRevisionJob", "status IN ('queued','running')"],
  ["ComicBatchJob", "status IN ('pending','queued','running')"],
  ["ComicExportJob", "status IN ('pending','queued','running')"],
  ["DramaBatchJob", "status IN ('pending','queued','running')"],
  ["MarketScanRun", "status IN ('queued','running','analyzing')"],
  ["ChapterArtifactSyncCheckpoint", "artifactType = 'timeline_finalization' AND status = 'running'"],
  ["OutlineFeedbackRun", "status IN ('pending','running')"],
];

function query(conditions) { return "SELECT " + conditions.map(([table, condition]) =>
  'EXISTS (SELECT 1 FROM "' + table + '" WHERE ' + condition + ")").join(" OR ") + " AS busy"; }
const activeQuery = query(active);
// Disabled RAG can retain queued rows for later activation. No worker can run them yet.
const workspaceQueries = [false,true].map(rag => query([
  ...active.filter(([table]) => rag || table !== "RagIndexJob"),
  ["ManuscriptImportSession", "status IN ('processing','splitting','analyzing','importing','running')"],
]));

function hasDurableWork(databasePath, {workspaceRag} = {}) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return db.prepare(workspaceRag === undefined ? activeQuery : workspaceQueries[Number(workspaceRag)]).get().busy === 1;
  } finally {
    db.close();
  }
}

module.exports = { hasDurableWork };
