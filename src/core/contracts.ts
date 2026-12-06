import { z } from 'zod';
import { createHash } from 'node:crypto';

export class MemoryError extends Error {
  constructor(public code: string, message = code, public details?: {required_operation?:string;hint:string}) { super(message); }
}
export const isoDateTime = z.string().datetime({ offset: true });
export const hash = (value: unknown) => createHash('sha256').update(typeof value === 'string' || value instanceof Uint8Array ? value : stable(value)).digest('hex');
export function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => JSON.stringify(k) + ':' + stable(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
const text = (max: number) => z.string().trim().min(1).max(max);
const request = z.string().uuid().describe('A fresh real UUID per tool operation; propose and commit need different UUIDs. Reuse only for an identical retry of the same operation, never send a placeholder.');
export const sourceSchema = z.object({
  source_type: z.enum(['user', 'code', 'document', 'web', 'test']),
  uri: text(2048), locator: text(500), revision_ref: text(256),
  checked_at: isoDateTime.describe('Actual source-check time as an ISO 8601 datetime with Z or timezone offset, for example 2026-01-01T00:00:00.000Z or 2026-01-01T08:00:00+08:00; never use placeholder text.'), source_hash: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();
export const validSchema = z.object({
  branch: text(256).optional(), commit: text(128).optional(), environment: text(256).optional(),
  expires_at: isoDateTime.optional()
}).strict();
export const verificationSchema = z.object({
  method:text(300),summary:text(1000),
  status:z.enum(['unverified','verified','disputed']).default('unverified').describe('Use unverified for ordinary storage. verified requires the connection to have separate verify permission and review evidence; explicit user confirmation alone does not grant it.'),
  basis:z.enum(['source_claim','model_inference','user_confirmation','code_review','document_review']).default('source_claim').describe('Provenance basis, independent of verification status. user_confirmation may be stored with status=unverified.'),
  evidence:text(2000).optional(),reviewer:text(256).optional(),reviewed_at:isoDateTime.optional()
}).strict();
const eventTime = isoDateTime.nullable().optional();
const episodeSchema = z.object({
  conversation_ref:text(500).optional(), session_ref:text(500).optional(), event_ref:text(500).optional(),
  speaker:text(180).nullable().optional(), event_time:eventTime, context:text(500).optional()
}).strict();
const effectiveTimeSchema = z.object({ valid_from:eventTime, valid_to:eventTime }).strict().refine(
  interval=>!interval.valid_from || !interval.valid_to || Date.parse(interval.valid_from)<Date.parse(interval.valid_to),
  {message:'valid_from must precede valid_to'}
);
export const versionRefSchema = z.object({memory_id:z.string().uuid(),revision:z.number().int().positive().safe()}).strict();
export const ownershipSchema=z.object({project_id:z.string().uuid().nullable(),scope:z.enum(['project','global'])}).strict()
  .refine(x=>(x.scope==='global')===(x.project_id===null),'global requires null project_id; project requires UUID');
export const planHashSchema=z.string().regex(/^[0-9a-f]{64}$/);
export const reassignSchema=z.object({
  request_id:request,records:z.array(versionRefSchema).min(1).max(64),destination:ownershipSchema,
  reason:text(500),plan_hash:planHashSchema.optional()
}).strict().refine(x=>new Set(x.records.map(r=>r.memory_id)).size===x.records.length,'record IDs must be distinct');
export const projectAliasesSchema=z.object({
  request_id:request,project_id:z.string().uuid(),aliases:z.array(z.string().startsWith('/').max(4096)).max(64),
  plan_hash:planHashSchema.optional()
}).strict();
export type Ownership=z.infer<typeof ownershipSchema>;
export const proposalRenewSchema=z.object({request_id:request,proposal_id:z.string().uuid()}).strict();
const retentionBase=z.object({request_id:request,plan_hash:planHashSchema.optional()});
export const retentionSchema=z.discriminatedUnion('action',[
  retentionBase.extend({action:z.literal('expire'),proposal_ids:z.array(z.string().uuid()).min(1).max(100)}).strict(),
  retentionBase.extend({action:z.literal('prune'),versions:z.array(versionRefSchema).min(1).max(100)}).strict(),
  retentionBase.extend({action:z.literal('retire'),record:versionRefSchema,reason:z.enum(['redundant','expired_history']),replacement:versionRefSchema.optional()}).strict()
]);
const citationSchema=versionRefSchema.extend({
  start:z.number().int().min(0).max(4000),end:z.number().int().min(1).max(4000),
  role:z.enum(['support','counterexample']).default('support')
}).strict();
const consolidationSchema=z.object({
  mode:z.enum(['multi_source','direct_statement']).default('multi_source'),
  citations:z.array(citationSchema).min(1).max(20)
}).strict().superRefine((spec,ctx)=>{
  if(new Set(spec.citations.map(c=>c.memory_id)).size!==spec.citations.length)
    ctx.addIssue({code:'custom',path:['citations'],message:'Use distinct memory IDs'});
  if(spec.citations.some(c=>c.end<=c.start||c.end-c.start>500))
    ctx.addIssue({code:'custom',path:['citations'],message:'Use a nonempty source span of at most 500 UTF-16 units'});
});
export const decisionStateSchema = z.enum(['unknown','proposed','adopted','rejected']);
export const lifecycleSchema = z.enum(['current','historical','quarantined']);
export const relationTypeSchema = z.enum(['supports','contradicts','supersedes','context_variant','related_to']);
const relationDraftSchema = z.object({
  target_id:z.string().uuid(),
  type:relationTypeSchema.exclude(['supersedes']),
  sources:z.array(sourceSchema).min(1).max(12)
}).strict();
export const recordSchema = z.object({
  project_id: z.string().uuid().nullable(), scope: z.enum(['project', 'global']),
  kind: z.enum(['preference', 'fact', 'decision', 'procedure', 'lesson']),
  title: text(180), content: text(4000), tags: z.array(text(80)).max(20).default([]),
  sources: z.array(sourceSchema).min(1).max(12),
  verification: verificationSchema,
  valid_for: validSchema.default({}),
  author_client: text(80), author_session: text(256),
  derived_from: z.array(z.object({ memory_id: z.string().uuid(), revision: z.number().int().positive() }).strict()).max(20).default([]),
  import_key: text(256).optional(),
  memory_form:z.enum(['legacy','episodic','semantic','procedural']).optional(),
  episode:episodeSchema.nullable().optional(), valid_time:effectiveTimeSchema.nullable().optional(),
  decision_state:decisionStateSchema.optional(), lifecycle:lifecycleSchema.optional(),
  subject_id:text(256).optional(), context_key:text(256).optional(), consolidation:consolidationSchema.optional()
}).strict().superRefine((r, ctx) => {
  if ((r.scope === 'global') !== (r.project_id === null)) ctx.addIssue({code:'custom', message:'global requires null project_id; project requires UUID'});
});
export type MemoryRecord = z.infer<typeof recordSchema>;
export const consolidationPreviewSchema=z.object({
  project_id:z.string().uuid().nullable(),scope:z.enum(['project','global']),
  title:text(180),claim:text(1000),kind:z.enum(['preference','fact','decision','procedure','lesson']),
  context:validSchema.omit({expires_at:true}).default({}),evidence:consolidationSchema
}).strict();
const proposeShape = { request_id: request, record: recordSchema,
  admission_id:z.string().uuid().optional().describe('Optional current admission receipt for this exact proposed write.'),
  target_id: z.string().uuid().optional(), expected_revision: z.number().int().positive().optional().describe('Updates only: current positive revision, together with target_id. For a new proposal omit both fields; revision 0 belongs to memory_commit.'),
  work_directory: z.string().startsWith('/').max(4096).optional().describe('Actual working directory for a project write. Resolve it first with memory_resolve_project.'),
  transition:z.enum(['new','reinforce','supersede','branch','quarantine']).optional(),
  expected_refs:z.array(versionRefSchema).min(1).max(10).optional(),
  relations:z.array(relationDraftSchema).min(1).max(10).optional(),
  version_evolution:z.object({
    from_commit:text(128),to_commit:text(128),sources:z.array(sourceSchema).min(2).max(12),
    adopt_legacy_identity:z.boolean().optional()
  }).strict().optional().describe('Explicit supersession across recorded code versions in the same context, backed by both revisions.')
};
const proposeBaseSchema = z.object(proposeShape).strict();
const refinePropose = (r: { target_id?: string; expected_revision?: number; transition?: string; expected_refs?: { memory_id: string }[]; relations?: { target_id: string }[]; version_evolution?: unknown }, ctx: z.RefinementCtx) => {
  if (Boolean(r.target_id) !== Boolean(r.expected_revision)) ctx.addIssue({code:'custom', message:'target_id and expected_revision required together'});
  const refs=new Set(r.expected_refs?.map(ref=>ref.memory_id));
  if (refs.size!==(r.expected_refs?.length??0))
    ctx.addIssue({code:'custom',message:'expected_refs must use distinct memory IDs'});
  if (r.relations?.some(relation=>!refs.has(relation.target_id)))
    ctx.addIssue({code:'custom',message:'every relation target requires an expected_refs revision'});
  if (r.transition==='quarantine' ? !r.target_id : Boolean(r.transition&&r.transition!=='supersede'&&r.target_id))
    ctx.addIssue({code:'custom',message:'plain revision updates omit transition; quarantine requires target_id; supersede replaces a different record in expected_refs'});
  if (r.transition==='supersede' && r.target_id && refs.has(r.target_id))
    ctx.addIssue({code:'custom',message:'an existing successor cannot replace itself'});
  if(r.version_evolution&&r.transition!=='supersede')
    ctx.addIssue({code:'custom',message:'version_evolution requires supersede'});
  if (r.transition && ['reinforce','supersede','branch'].includes(r.transition) && !refs.size)
    ctx.addIssue({code:'custom',message:'reinforce, supersede and branch require expected_refs'});
};
export const proposeSchema = proposeBaseSchema.superRefine(refinePropose);
export const admissionCandidateSchema = z.object({ ...proposeShape, request_id: request.optional() }).strict().superRefine(refinePropose);
export type AdmissionCandidateInput = z.infer<typeof admissionCandidateSchema>;
export const commitSchema = z.object({ request_id: request, proposal_id: z.string().uuid(), expected_revision: z.number().int().nonnegative() }).strict();
export const forgetPreviewSchema=z.object({memory_id:z.string().uuid(),expected_revision:z.number().int().positive()}).strict();
export const forgetSchema=forgetPreviewSchema.extend({request_id:request,plan_hash:planHashSchema.optional()}).strict();
export const feedbackSchema = z.object({
  request_id:request, task_id:z.string().uuid(), page_receipt:z.string().uuid(),
  used:z.array(versionRefSchema).min(1).max(2),
  outcome:z.enum(['useful','irrelevant','misleading']),
  basis:z.enum(['agent_report','test_result','user_evaluation']), evidence_ref:text(500).optional()
}).strict().superRefine((input,ctx)=>{
  if(new Set(input.used.map(ref=>ref.memory_id)).size!==input.used.length)
    ctx.addIssue({code:'custom',path:['used'],message:'Use distinct memory IDs'});
  if(input.basis!=='agent_report'&&!input.evidence_ref)
    ctx.addIssue({code:'custom',path:['evidence_ref'],message:'An outcome reference is required for this basis'});
});
export const recallSchema = z.object({
  query: text(512).optional(), ids: z.array(z.string().uuid()).min(1).max(10).optional(),
  versions:z.array(versionRefSchema).min(1).max(10).optional(),
  exclude_ids:z.array(z.string().uuid()).max(64).optional().describe('Task-local exclusions. Applies before candidate selection and to exact reads. A continuation keeps its original exclusions.'),
  task_id:z.string().uuid().optional().describe('Bound task exclusions created from the current request. Continue using the same task ID for all reads.'),
  subject_id:text(256).optional(), context_key:text(256).optional(),
  graph:z.boolean().optional(),
  as_of:isoDateTime.optional(), include_history:z.boolean().optional(), decision_state:decisionStateSchema.optional(),
  project_id: z.string().uuid().optional(), include_global: z.boolean().optional(),
  context: validSchema.omit({expires_at:true}).default({}), limit: z.number().int().positive().safe().optional(),
  exact_only:z.boolean().default(false),token_budget:z.number().int().min(512).max(1000000).optional(),
  mode:z.enum(['auto','focused','broad']).optional(),view:z.enum(['chunks','evidence']).optional(),
  detail:z.enum(['compact','full']).optional(),
  cursor:text(160).optional(),debug:z.boolean().default(false),max_bytes:z.number().int().min(2048).max(1048576).optional()
}).strict().superRefine((r,ctx) => {
  if (Number(Boolean(r.query))+Number(Boolean(r.ids))+Number(Boolean(r.cursor))+Number(Boolean(r.versions))!==1)
    ctx.addIssue({code:'custom', message:r.versions?'exactly one of query, ids, cursor or versions required':'exactly one of query, ids or cursor required'});
  if(r.exact_only && !r.query)ctx.addIssue({code:'custom',message:'exact_only requires query'});
  if(r.graph && !r.query && !r.cursor)ctx.addIssue({code:'custom',message:'graph requires query or cursor'});
});
export const resolveProjectSchema=z.object({path:z.string().startsWith('/').max(4096)}).strict();
export const configSchema = z.object({
  database: z.string().startsWith('/'), model_dir: z.string().startsWith('/'),
  maintenance_state:z.string().startsWith('/').optional(),
  installation_manifest:z.string().startsWith('/').optional(),
  require_work_directory:z.boolean().default(false),
  retention:z.object({
    proposal_days:z.number().int().min(1).max(365).default(7),
    history_days:z.number().int().min(1).max(3650).default(90),
    recovery_days:z.number().int().min(1).max(3650).default(90),
    keep_revisions:z.number().int().min(1).max(100).default(5)
  }).strict().default({}),
  allowed_projects: z.array(z.string().uuid()).min(1), all_projects: z.boolean().default(false), allow_global: z.boolean().default(false),
  operations: z.array(z.enum(['recall','propose','commit','forget','manage','verify','feedback'])).min(1).default(['recall']),
  connection_id:text(256).default('local-core'),
  semantic_threshold: z.number().min(0).max(1).default(0.425),
  evidence_threshold: z.number().min(0).max(1).default(0.575),
  dtype: z.enum(['fp32','q8']).default('fp32'), threads: z.number().int().min(1).max(8).default(2),
  response_token_budget:z.number().int().min(512).max(1000000).default(6000),
  page_response_bytes:z.number().int().min(2048).max(1048576).default(32000),
  page_item_limit:z.number().int().min(1).max(10000).default(128),
  page_candidate_budget:z.number().int().min(32).max(10000).default(512),
  page_time_budget_ms:z.number().int().min(10).max(60000).default(2000),
  query_ttl_seconds:z.number().int().min(1).max(86400).default(1800),
  cache_max_bytes:z.number().int().min(65536).max(1073741824).default(67108864),
  cache_query_max_bytes:z.number().int().min(16384).max(1073741824).default(8388608),
  cache_disk_max_bytes:z.number().int().min(1048576).max(4294967296).default(134217728),
  cache_cleanup_rows:z.number().int().min(1).max(4096).default(256),
  diagnostics:z.boolean().default(false),
  graph_enabled:z.boolean().default(false),
  context_pack_enabled:z.boolean().default(false),
  learned_graph_enabled:z.boolean().default(false),
  feedback_policy:z.enum(['observe','trusted_outcomes']).default('observe')
}).strict();
export type Config = z.infer<typeof configSchema>;
export type RecallInput = z.infer<typeof recallSchema>;
export type ProposeInput = z.infer<typeof proposeSchema>;
export interface Chunk { text: string; start: number; end: number; tokens: number; vector: Float32Array }
export interface Encoder {
  profile(): Promise<{id:string; manifest:unknown}>;
  query(text:string): Promise<Float32Array>;
  chunks(title:string,content:string): Promise<Chunk[]>;
  close?(): void;
}
export function applicability(valid: z.infer<typeof validSchema>, context: RecallInput['context']): 'current'|'requires_check'|'excluded' {
  if (valid.expires_at && Date.parse(valid.expires_at) <= Date.now()) return 'excluded';
  let missing = false;
  for (const key of ['branch','commit','environment'] as const) {
    if (valid[key] && context[key] && valid[key] !== context[key]) return 'excluded';
    if (valid[key] && !context[key]) missing = true;
  }
  return missing ? 'requires_check' : 'current';
}
