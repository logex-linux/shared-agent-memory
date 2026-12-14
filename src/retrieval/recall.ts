import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { MemoryError, verificationSchema, hash, type Config, type Encoder, type RecallInput } from '../core/contracts.js';
import { hasTerm, identifiers, ftsQuery, terms } from './lexical.js';
import { answerIntent, factState, focusTerms, evidenceWindow, pageSupportAssessment, referenceEvidence, supportAssessment, supportRequirements,
    type FactState, type SupportAssessment, type SupportRequirement } from './evidence.js';
import { prepared } from '../storage/statements.js';
import { RetrievalProfile } from './profile.js';
import { QueryState, authority } from './state.js';
import { taskExclusions } from './task-override.js';
import type { packEvidence } from './context-pack.js';
import { extendedMetadata } from '../memory/versions.js';
import { coversEffectiveTime, declaredFactState, decisionIntent, TEMPORAL_EXCEPTION, temporalPredicate } from '../memory/temporal.js';
import { destination, graphBonus, graphEpoch, graphVersion, GraphReader, GRAPH_PAGE_WORK, GRAPH_SEEDS, readGraph, startGraph,
    type GraphPath, type GraphProgress } from './graph.js';
type Context = {
    db: DatabaseSync;
    config: Config;
    encoder: Encoder;
    generation: () => number;
    checkpoint?: (point: string) => void;
    packPage?: typeof packEvidence;
};
type Candidate = {
    specificTopic?: boolean;
    id: string;
    head: number;
    rrf: number;
    exact: number;
    cosine?: number;
    coverage: number;
    reasons: string[];
    hits: [
        number,
        number
    ][];
    project: string;
    topic: string;
    period: string;
    source: string;
    family: string;
    matchedTags: string[];
    tagMatch: boolean;
    kind: string;
    requiresCheck: boolean;
    base: number;
    admitted: boolean;
    graphPath?: GraphPath;
    answer?: { state: FactState; coverage: number; alignment: number; checked: string; salient?: boolean; subjectMatches?: number; referenceBackground?: boolean; support?: SupportAssessment };
};
const blob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const INCOMPLETE_INDEX = `(NOT EXISTS(SELECT 1 FROM memory_chunks c WHERE c.memory_id=s.memory_id)
    OR EXISTS(SELECT 1 FROM memory_chunks c WHERE c.memory_id=s.memory_id AND
      (c.revision!=s.revision OR c.profile_id!=s.profile_id OR c.id NOT IN (SELECT chunk_id FROM memory_vec))))`;
type IndexSnapshot = {
    stamp: string;
    profile?: string;
    healthy?: boolean;
    chunks?: number;
    hasExpiry?: boolean;
    hasTemporalException?: boolean;
    activeTagCounts?: Map<string, number>;
    eligibleTopicCounts?: Map<string, Map<string, number>>;
};
function measureDiagnosticsBytes(obj: any, diag: { response_bytes: number; estimated_tokens: number }) {
    let bytes = 0;
    for (let i = 0; i < 4; i++) {
        bytes = Buffer.byteLength(JSON.stringify(obj));
        const tokens = estimateTokens(bytes);
        if (bytes === diag.response_bytes && tokens === diag.estimated_tokens) return bytes;
        diag.response_bytes = bytes;
        diag.estimated_tokens = tokens;
    }
    return bytes;
}
const indexSnapshots = new WeakMap<DatabaseSync, IndexSnapshot>();
const chunkTermCaches = new WeakMap<DatabaseSync, { stamp: string; cache: Map<string, Set<string>> }>();
function getChunkTermCache(db: DatabaseSync, stamp: string) {
    let entry = chunkTermCaches.get(db);
    if (!entry || entry.stamp !== stamp) {
        entry = { stamp, cache: new Map() };
        chunkTermCaches.set(db, entry);
    }
    return entry.cache;
}
function indexSnapshot(main:DatabaseSync,db:DatabaseSync,generation:number) {
    // Read after pinning the main WAL snapshot. data_version tracks other
    // connections, while total_changes covers repairs on this connection.
    const external=db.prepare('PRAGMA main.data_version').get()!.data_version;
    const local=db.prepare('SELECT total_changes() AS n').get()!.n;
    const stamp=`${generation}:${external}:${local}`;
    const cached=indexSnapshots.get(main);
    if(cached?.stamp===stamp)return cached;
    const fresh:IndexSnapshot={stamp};
    indexSnapshots.set(main,fresh);
    return fresh;
}
function validateIndex(db:DatabaseSync, snapshot:IndexSnapshot, profile:string, eligible:ReturnType<typeof eligibility>) {
    // A healthy library is valid for every scope and effective time. When an
    // index is damaged, check the eligible subset to retain scoped behavior.
    if(snapshot.healthy===undefined || snapshot.profile!==profile) {
        snapshot.healthy=!db.prepare(`SELECT 1 FROM memory_search s WHERE s.status='active'
            AND (s.profile_id IS NOT ? OR ${INCOMPLETE_INDEX}) LIMIT 1`).get(profile);
        snapshot.profile=profile;
    }
    if(snapshot.healthy)return null;
    if(db.prepare(`SELECT 1 FROM memory_search s WHERE ${eligible.sql} AND ${INCOMPLETE_INDEX} LIMIT 1`).get(...eligible.params))
        return 'INDEX_INCOMPLETE';
    return db.prepare(`SELECT 1 FROM memory_search s WHERE ${eligible.sql} AND s.profile_id IS NOT ? LIMIT 1`).get(...eligible.params,profile)
        ? 'INDEX_PROFILE_MISMATCH' : null;
}
// These describe the request, rather than its subject; they must not dominate IDF anchors.
const salienceScaffolding=new Set(terms('用户 已 废弃 改用 决定 配置 入口 最近 排错 记录 相关 当前 已有 既有'));
export const estimateTokens = (bytes: number) => Math.ceil(bytes / 3);
export function readScopePredicate(input: Pick<RecallInput,'project_id'|'include_global'|'exclude_ids'>,config:Config,taskIds?:string[]) {
    const includeGlobal = Boolean(input.include_global ?? (!input.project_id && config.allow_global));
    const params: SQLInputValue[] = [];
    let sql: string;
    if (input.project_id) {
        const projectSql = "s.scope='project' AND s.project_id IN (SELECT p.id FROM projects p WHERE p.id=?)";
        params.push(input.project_id);
        sql = includeGlobal ? `s.status='active' AND ((${projectSql}) OR s.scope='global')` : `s.status='active' AND ${projectSql}`;
    } else if (config.all_projects) {
        const projectSql = "s.scope='project' AND s.project_id IN (SELECT p.id FROM projects p)";
        sql = includeGlobal ? `s.status='active' AND ((${projectSql}) OR s.scope='global')` : `s.status='active' AND ${projectSql}`;
    } else if (config.allowed_projects.length === 0) {
        sql = includeGlobal ? "s.status='active' AND s.scope='global'" : "s.status='active' AND 0";
    } else {
        const projectSql = "s.scope='project' AND s.project_id IN (SELECT p.id FROM projects p WHERE p.id IN (SELECT value FROM json_each(?)))";
        params.push(JSON.stringify(config.allowed_projects));
        sql = includeGlobal ? `s.status='active' AND ((${projectSql}) OR s.scope='global')` : `s.status='active' AND ${projectSql}`;
    }
    if(input.exclude_ids?.length) {
        sql+=' AND s.memory_id NOT IN (SELECT value FROM json_each(?))';
        params.push(JSON.stringify(input.exclude_ids));
    }
    if(taskIds?.length) {
        sql+=' AND s.memory_id NOT IN (SELECT value FROM json_each(?))';
        params.push(JSON.stringify(taskIds));
    }
    return {sql,params};
}
export function eligibility(db:DatabaseSync,input: RecallInput, config: Config, effectiveAt:string,taskIds?:string[],readAt=new Date().toISOString(),snapshot?:IndexSnapshot) {
    let {sql,params}=readScopePredicate(input,config,taskIds);
    if (input.versions) return {sql,params};
    for(const key of ['subject_id','context_key'] as const)if(input[key]!==undefined) {
        sql+=` AND s.${key}=?`;
        params.push(input[key]);
    }
    if (snapshot) {
        snapshot.hasExpiry ??= Boolean(db.prepare('SELECT 1 FROM memory_search WHERE expires_at IS NOT NULL LIMIT 1').get());
        snapshot.hasTemporalException ??= Boolean(db.prepare(`SELECT 1 FROM memory_search WHERE ${TEMPORAL_EXCEPTION} LIMIT 1`).get());
    }
    if (!snapshot || snapshot.hasExpiry) {
        sql += ' AND (s.expires_at IS NULL OR julianday(s.expires_at)>julianday(?))';
        params.push(readAt);
    }
    for (const [column, key] of [['branch', 'branch'], ['commit_ref', 'commit'], ['environment', 'environment']] as const) {
        const value = input.context[key];
        if (value !== undefined && value !== null) {
            sql += ` AND (s.${column} IS NULL OR s.${column}=?)`;
            params.push(value);
        }
    }
    const temporal=temporalPredicate(db,input,effectiveAt,snapshot?.hasTemporalException);
    for(const clause of temporal.clauses)sql += ' AND '+clause;
    return { sql, params:[...params,...temporal.params] };
}
const broadIntent = (q: string) => /(长期|稳定.*偏好|归纳|总结|跨项目|多年来|反复.*选择|patterns?|career|across.*projects|long.term|over time|summari)/i.test(q)
    || /(偏好|习惯|倾向|审美|preferences?)/i.test(q)&&!identifiers(q).some(id=>id.includes('/'));
// Direct reference or specific, salient semantic evidence can precede weak
// background. Missing applicability context is still returned as requires_check.
const directEvidence = (c: Candidate | undefined, threshold: number) => Boolean(c && !c.answer?.referenceBackground &&
    (c.answer?.support ? c.answer.support.level==='direct' :
        c.exact>0&&Math.max(c.coverage,c.answer?.coverage??0)>=.6
        || c.specificTopic&&c.answer?.salient&&(c.answer.coverage>=.6)&&(c.cosine??0)>=threshold));
// Agreement between indexed and local subject terms can override a legacy
// anchor. A lone identifier, generic vocabulary or semantic score cannot.
const subjectCoverage = (c: Candidate) => Math.min(c.coverage, c.answer?.coverage ?? 0);
function assess(c: Candidate, config: Config, broad: boolean, progress: any) {
    const semantic = (c.cosine ?? 0) >= config.semantic_threshold, strong = (c.cosine ?? 0) >= config.evidence_threshold;
    const core = c.exact > 0 || c.coverage >= .6 || semantic && (c.coverage >= .2 || strong);
    const hints: string[] = progress.hints ?? [];
    c.tagMatch = c.matchedTags.some(t => hints.includes(t));
    const tail = hints.length ? c.exact > 0 || c.tagMatch && (semantic || c.coverage >= .2) || core && (c.cosine ?? 0) >= Math.max(config.evidence_threshold, (progress.peak ?? 1) - .04) : core || broad && semantic && c.family === progress.family;
    c.admitted = progress.anchors?.includes(c.id) || tail;
    c.base = c.rrf + Math.min(c.exact, 3) * .01;
    if (!broad && c.answer) {
        const a=c.answer, peak=progress.peak??0, topicBridge=(progress.identifierTopics??[]).includes(c.topic);
        const local = a.coverage>0, near = (c.cosine??0)>=Math.max(config.evidence_threshold,peak-.04);
        // A semantic-only candidate remains possible. It must have a strong distribution signal;
        // exact IDs are complementary, never a mandatory constraint outside exact_only.
        c.admitted = tail || topicBridge&&semantic || near || a.coverage>=.5 || !progress.hasIdentifiers&&progress.anchors?.includes(c.id);
        if (progress.hasIdentifiers && c.exact===0 && !topicBridge)
            c.admitted = local&&strong&&a.coverage>=.5 || (c.cosine??0)>=Math.max(config.evidence_threshold,peak+.04);
        // Provenance labels shared by a large part of the library are not topical evidence.
        // Keep semantic paraphrases; lexical/background matches need local, distinctive support.
        if (!c.specificTopic && c.exact===0)
            c.admitted = (c.cosine??0)>=Math.min(1,config.evidence_threshold+.1) || near&&a.coverage>=.2 || a.coverage>=.5&&Boolean(a.salient) || semantic&&Boolean(a.salient)&&(a.coverage>=.2||(a.subjectMatches??0)>=2);
        c.base = c.rrf + Number(c.exact>0)*.06 + a.coverage*.045 + a.alignment*.035;
    }
}
export async function retrieve(ctx: Context, request: RecallInput, channel: 'hybrid' | 'lexical' | 'vector', graphFallback?:string) {
    const { config, encoder } = ctx, profileTrace=(request.debug||config.diagnostics)?new RetrievalProfile():undefined, db=profileTrace?.database(prepared(ctx.db))??prepared(ctx.db), start = performance.now(), debug = request.debug || config.diagnostics;
    const d = { elapsed_ms: 0, candidate_ids: 0, candidates_ranked: 0, full_body_records_read: 0, full_body_bytes_read: 0, json_parses: 0, metadata_json_parses: 0, chunk_text_rows_read: 0, vector_queries: 0, vector_rows_returned: 0, vector_internal_scanned: null, vector_distance_computations: null, query_embeddings: 0, response_bytes: 0, estimated_tokens: 0, content_estimated_tokens: 0, token_estimator: 'ceil(utf8_bytes/3)', cache_replay: false, ranking_chunk_rows_read: 0 };
    let traceResponse:any,traceBudget=config.page_response_bytes;
    const parse = (s: string, metadata = false) => { d.json_parses++; if (metadata)
        d.metadata_json_parses++; return JSON.parse(s); };
    const expansion = request.versions ? 'versions' : request.ids ? 'ids' : undefined;
    const versions = new Map(request.versions?.map(ref=>[ref.memory_id+':'+ref.revision,ref]));
    let effectiveAt=request.as_of??new Date().toISOString();
    let graphReader:GraphReader|undefined, graphState:GraphProgress|undefined;
    let graphAttempted=false, graphExamined=0, graphAccepted=0;
    let runtimeProfile:string|null=null;
    let input = request, queryVector: Buffer | null = null, profile: string | null = null, retrievalMode: string = expansion ?? channel, warnings: string[] = [], state: QueryState | undefined, durable: QueryState | undefined, q = '', page = 0, resolved = 'focused', progress: any = { vectorDone: channel === 'lexical', ftsDone: channel === 'vector', idDone: false, vectorRank: 0, ftsRank: 0, batch: 32, warnings: [] }, savedPage: any;
    const openState = () => {
        const opened=performance.now();
        const cache=QueryState.open(ctx.db,config);
        profileTrace?.add('state_open',performance.now()-opened);
        const cleaning=performance.now();cache.cleanupIfExpired();profileTrace?.add('cleanup',performance.now()-cleaning);
        return cache;
    };
    const lockState = (cache:QueryState) => {
        ctx.checkpoint?.('recall:before_state_lock');
        const lockStarted=performance.now();cache.begin();profileTrace?.add('state_wait',performance.now()-lockStarted);
        ctx.checkpoint?.('recall:state_locked');
    };
    if (!request.cursor && request.query && request.exact_only) {
        const preflightStarted=performance.now();
        db.exec('BEGIN');
        let preHit:unknown;
        let preGen=0, preAuth='', preResolved='focused', preOverlay:ReturnType<typeof taskExclusions>|undefined;
        try {
            preGen=ctx.generation();
            preAuth=authority(config,db);
            preOverlay=request.task_id?taskExclusions(ctx.db,config,preGen,request.task_id):undefined;
            const preReadAt=new Date().toISOString();
            const preEligible=eligibility(db,request,config,effectiveAt,preOverlay?.ids,preReadAt);
            ctx.checkpoint?.('recall:read_snapshot');
            if(authority(config,db)!==preAuth)throw new MemoryError('CURSOR_SCOPE_CHANGED');
            const preIds=identifiers(request.query);
            preHit=preIds.length?db.prepare(`WITH matches AS MATERIALIZED (SELECT 1 FROM chunk_identifiers i JOIN memory_chunks c ON c.id=i.chunk_id JOIN memory_search s ON s.memory_id=i.memory_id WHERE i.identifier IN (SELECT value FROM json_each(?)) AND ${preEligible.sql} AND c.revision=s.revision AND c.profile_id=s.profile_id LIMIT 1) SELECT 1 FROM matches LIMIT 1`).get(JSON.stringify(preIds),...preEligible.params):undefined;
            if(preHit) {
                db.exec('COMMIT');
                profileTrace?.add('candidate_sql',performance.now()-preflightStarted);
            }
        } catch(error) {
            if(db.isTransaction)db.exec('ROLLBACK');
            throw error;
        }
        if(!preHit) {
            try {
                profileTrace?.add('fts_identifiers',performance.now()-preflightStarted);
                preResolved=request.mode==='broad'||(!request.mode||request.mode==='auto')&&broadIntent(request.query)?'broad':'focused';
                const preOptions={limit:request.limit??(preResolved==='focused'?8:config.page_item_limit),token_budget:Math.min(request.token_budget??config.response_token_budget,config.response_token_budget),max_bytes:Math.min(request.max_bytes??config.page_response_bytes,config.page_response_bytes),view:request.view??'chunks',detail:request.detail??'full'};
                const isPreCompact=preOptions.detail==='compact'&&preOptions.view==='evidence';
                const preGraphReason=request.graph?(graphFallback??(!config.graph_enabled?'GRAPH_DISABLED':'GRAPH_EXACT_ONLY')):undefined;
                const preWarnings=preGraphReason?[preGraphReason]:[];
                const prePlan:any={mode:preResolved,assessment:'heuristic',view:preOptions.view,stop_reason:'insufficient',more_unexamined:false,coverage:{projects:0,periods:0,topics:0},...(isPreCompact&&{detail:'compact'}),...(preGraphReason&&{graph:{state:['GRAPH_DISABLED','GRAPH_EXACT_ONLY'].includes(preGraphReason)?'disabled':'degraded',reason:preGraphReason}})};
                const preResult:any={items:[],generation:preGen,retrieval_mode:retrievalMode,warnings:preWarnings,empty_reason:'no_relevant_evidence',evidence_status:'insufficient',has_more:false,next_cursor:null,retrieval:prePlan};
                if(Buffer.byteLength(JSON.stringify(preResult))>preOptions.max_bytes)throw new MemoryError('PAGE_BUDGET_TOO_SMALL');
                d.elapsed_ms=Number((performance.now()-start).toFixed(3));
                d.content_estimated_tokens=estimateTokens(Buffer.byteLength(JSON.stringify(preResult)));
                if(debug){
                    preResult.diagnostics=d;
                    measureDiagnosticsBytes(preResult,d);
                }
                if(Buffer.byteLength(JSON.stringify(preResult))>preOptions.max_bytes)throw new MemoryError('PAGE_BUDGET_TOO_SMALL');
                const packed=ctx.packPage?.(db,config,request,preResult,{...preOptions,effectiveAt,readAt:new Date().toISOString(),taskIds:preOverlay?.ids});
                ctx.checkpoint?.('recall:state_updated');
                if(authority(config,db)!==preAuth)throw new MemoryError('CURSOR_SCOPE_CHANGED');
                ctx.checkpoint?.('recall:before_commit');
                db.exec('COMMIT');
                ctx.checkpoint?.('recall:canonical_released');
                ctx.checkpoint?.('recall:committed');
                if(profileTrace&&debug){
                    profileTrace.add('total',performance.now()-start);
                    Object.assign(d,{stages_ms:profileTrace.times,state_lock:{wait_ms:0,held_ms:0,transactions:0},memory:process.memoryUsage()});
                    if(Buffer.byteLength(JSON.stringify(preResult))>preOptions.max_bytes){delete (d as any).stages_ms;delete (d as any).state_lock;delete (d as any).memory;}
                    measureDiagnosticsBytes(preResult,d);
                }
                traceResponse=preResult;
                return packed??preResult;
            } catch(error) {
                if(db.isTransaction)db.exec('ROLLBACK');
                throw error;
            }
        }
    }
    const embeddingStarted=performance.now();
    if (!request.cursor && request.query && channel !== 'lexical')
        try {
            profile = (await encoder.profile()).id;
            d.query_embeddings++;
            queryVector = blob(await encoder.query(request.query));
        }
        catch (e) {
            if (e instanceof MemoryError && e.code === 'QUERY_TOO_LONG')
                throw e;
            retrievalMode = 'lexical_degraded';
            warnings.push('EMBEDDING_UNAVAILABLE');
        }
    profileTrace?.add('embedding',performance.now()-embeddingStarted);
    try {
        if (request.cursor) {
            state=durable=openState();
            if(config.graph_enabled) {
                const row=state.lookup(request.cursor).row;
                // Only graph cursors need model-profile I/O. The locked lookup
                // below revalidates the row and its current authority.
                if(row.profile && JSON.parse(row.progress).graph && row.authority===authority(config,db)) {
                    const checking=performance.now();
                    try { runtimeProfile=(await encoder.profile()).id; }
                    catch { runtimeProfile=null; }
                    profileTrace?.add('embedding',performance.now()-checking);
                }
            }
            state.attach(ctx.db);
            lockState(state);
            const found = state.lookup(request.cursor);
            q = found.row.id;
            page = found.page;
            input = parse(found.row.input);
            queryVector = found.row.vector ? Buffer.from(found.row.vector) : null;
            profile = found.row.profile;
            retrievalMode = found.row.retrieval_mode;
            resolved = found.row.resolved;
            progress = parse(found.row.progress);
            effectiveAt=progress.effectiveAt??input.as_of??effectiveAt;
            warnings = progress.warnings;
            for (const key of ['project_id', 'include_global', 'include_history', 'decision_state', 'graph','subject_id','context_key','task_id'] as const)
                if (request[key] !== undefined && request[key] !== input[key])
                    throw new MemoryError('CURSOR_QUERY_MISMATCH');
            if (request.mode !== undefined) {
                const originalMode = input.mode ?? 'auto';
                const modeMatches = request.mode === originalMode || (originalMode === 'auto' && request.mode === resolved);
                if (!modeMatches)
                    throw new MemoryError('CURSOR_QUERY_MISMATCH');
            }
            if (request.as_of !== undefined && (input.as_of === undefined || Date.parse(request.as_of) !== Date.parse(input.as_of)))
                throw new MemoryError('CURSOR_QUERY_MISMATCH');
            if(request.exclude_ids!==undefined && hash(request.exclude_ids)!==hash(input.exclude_ids??[]))
                throw new MemoryError('CURSOR_QUERY_MISMATCH');
            if (Object.keys(request.context).length && hash(request.context) !== hash(input.context))
                throw new MemoryError('CURSOR_QUERY_MISMATCH');
        }
        // Freeze expiry after query encoding; all channels and materialization share this snapshot.
        const candidateStarted=performance.now();db.exec('BEGIN');
        const gen = ctx.generation(), auth = authority(config, db);
        const overlay=input.task_id?taskExclusions(ctx.db,config,gen,input.task_id):undefined;
        if(request.cursor && overlay?.binding!==progress.task_binding)throw new MemoryError('CURSOR_TASK_CHANGED');
        const readAt=new Date().toISOString();
        const snapshot=expansion?undefined:indexSnapshot(ctx.db,db,gen);
        const eligible = eligibility(db,input,config,effectiveAt,overlay?.ids,readAt,snapshot);
        if(!expansion && !request.cursor) {
            ctx.checkpoint?.('recall:read_snapshot');
            if(authority(config,db)!==auth)throw new MemoryError('CURSOR_SCOPE_CHANGED');
            state=QueryState.workspace(config);
        }
        if (state) {
            if (request.cursor) {
                const row = state.db.prepare('SELECT authority,generation FROM queries WHERE id=?').get(q) as any;
                if (row.authority !== auth)
                    throw new MemoryError('CURSOR_SCOPE_CHANGED');
                if (row.generation !== gen)
                    throw new MemoryError('CURSOR_STALE');
                if(progress.graph) {
                    graphState=progress.graph;
                    const learned=config.learned_graph_enabled&&!input.as_of;
                    if(!config.graph_enabled || graphState!.version!==graphVersion(learned) ||
                       graphState!.profile!==profile || profile!==null&&runtimeProfile!==profile ||
                       graphState!.epoch!==readGraph(()=>graphEpoch(db,learned)))throw new MemoryError('CURSOR_GRAPH_CHANGED');
                }
                savedPage = state.db.prepare('SELECT * FROM pages WHERE q=? AND n=?').get(q, page);
                if (!savedPage && page !== Number((state.db.prepare('SELECT coalesce(max(n),-1)+1 n FROM pages WHERE q=?').get(q) as any).n))
                    throw new MemoryError('CURSOR_INVALID');
            }
            else {
                resolved = input.mode === 'broad' || (!input.mode || input.mode === 'auto') && broadIntent(input.query!) ? 'broad' : 'focused';
                progress.vectorDone = !queryVector;
                progress.ftsDone = channel === 'vector' && retrievalMode !== 'lexical_degraded';
                progress.idDone = !identifiers(input.query!).length || (channel === 'vector' && !input.exact_only && retrievalMode !== 'lexical_degraded');
                progress.warnings = warnings;
                progress.effectiveAt=effectiveAt;
                if(overlay)progress.task_binding=overlay.binding;
                if(input.graph) {
                    if(graphFallback)progress.graphReason=graphFallback;
                    else if(!config.graph_enabled)progress.graphReason='GRAPH_DISABLED';
                    else if(input.exact_only)progress.graphReason='GRAPH_EXACT_ONLY';
                    else {
                        const learned=config.learned_graph_enabled&&!input.as_of;
                        graphState=progress.graph=startGraph(readGraph(()=>graphEpoch(db,learned)),profile,learned);
                    }
                    if(progress.graphReason)warnings.push(progress.graphReason);
                }
                q = state.create({ authority: auth, generation: gen, input: JSON.stringify(input), vector: queryVector, profile, retrieval_mode: retrievalMode, resolved, progress: JSON.stringify(progress), expires: Date.now() + config.query_ttl_seconds * 1000 });
            }
        }
        if (queryVector && retrievalMode !== 'lexical_degraded' && !savedPage) {
            const check=()=>validateIndex(db,snapshot!,profile!,eligible);
            const problem=profileTrace?profileTrace.stage('index_validation',check):check();
            if (problem) {
                if (request.cursor)
                    throw new MemoryError('CURSOR_INDEX_CHANGED');
                warnings.push(problem);
                retrievalMode = 'lexical_degraded';
                progress.vectorDone = true;
                progress.ftsDone = false;
                progress.idDone = !identifiers(input.query!).length;
            }
        }
        if(graphState)graphReader=readGraph(()=>new GraphReader(db,eligible,input,graphState!.learnedAt));
        const local = { vector: new Set<string>(), fts: new Set<string>(), identifier: new Set<string>() }, candidates = new Map<string, Candidate>();
        let work = 0, lowGain = false;
        // Local exclusion already covers this request; persist each channel once.
        const seen = (ch: keyof typeof local, id: string) => { local[ch].add(id); };
        const exclusion = (ch: keyof typeof local) => {
            const parts: string[] = [];
            if (request.cursor) parts.push(`s.memory_id NOT IN (SELECT id FROM retrieval_state.seen WHERE q=? AND channel='${ch}')`);
            if (local[ch].size > 0) parts.push('s.memory_id NOT IN (SELECT value FROM json_each(?))');
            return parts.length ? parts.join(' AND ') : '1=1';
        };
        const excluded = (ch: keyof typeof local) => [
            ...(request.cursor ? [q] : []),
            ...(local[ch].size > 0 ? [JSON.stringify([...local[ch]])] : []),
        ];
        const analysisMetadata=new Map<string,any>(),topicCounts=new Map<string,number>(),dirty=new Set<string>();
        // Precomputed once per query; candidate hydration is a hot path.
        const queryLower=(input.query??'').toLowerCase();
        let eligibleTopicKey: string | undefined;
        const hydrateCandidates = (ids: string[]) => {
            const missing = [...new Set(ids)].filter(id => !candidates.has(id));
            if (!missing.length) return;
            if (request.cursor) {
                for (const old of state!.db.prepare('SELECT id,data FROM candidates WHERE q=? AND id IN (SELECT value FROM json_each(?))').all(q, JSON.stringify(missing)) as any[]) {
                    candidates.set(old.id, parse(old.data));
                    dirty.add(old.id);
                }
            }
            const uncached = missing.filter(id => !candidates.has(id));
            if (!uncached.length) return;
            const rows = db.prepare("SELECT s.memory_id,s.project_id,s.branch,s.commit_ref,s.environment,json_extract(s.metadata,'$.kind') kind,json_extract(s.metadata,'$.title') title,json_extract(s.metadata,'$.verification.basis') basis,json_extract(s.metadata,'$.verification.status') status,json_extract(s.metadata,'$.decision_state') decision_state,json_extract(s.metadata,'$.tags') tags,json_extract(s.metadata,'$.sources[0].checked_at') date,json_extract(s.metadata,'$.sources[0].uri') source FROM memory_search s WHERE s.memory_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(uncached)) as any[];
            for (const r of rows) {
                const id = String(r.memory_id);
                analysisMetadata.set(id, r);
                dirty.add(id);
                const tags: string[] = parse(r.tags ?? '[]');
                const topic = tags.at(-1);
                candidates.set(id, { id, head: 0, rrf: 0, exact: 0, coverage: 0, reasons: [], hits: [], project: r.project_id ?? 'global', topic: hash(tags.at(-1) ?? r.kind), period: (r.date ?? 'unknown').slice(0, 7), source: hash((r.source ?? '').replace(/\/[^/]*$/, '')), family: tags.length ? hash(tags[0]) : '', matchedTags: tags.filter(t => t.length >= 2 && queryLower.includes(t.toLowerCase())), tagMatch: false, kind: r.kind, requiresCheck: Boolean(r.branch && !input.context.branch || r.commit_ref && !input.context.commit || r.environment && !input.context.environment), base: 0, admitted: false });
                const sourceParts = String(r.source ?? '').toLowerCase().split(/[/.]/);
                const sourceLabel = topic && sourceParts.includes(topic.toLowerCase());
                if (resolved === 'focused' && sourceLabel && !topicCounts.has(topic)) {
                    if (snapshot && !snapshot.activeTagCounts) {
                        const map = new Map<string, number>();
                        for (const tr of db.prepare("SELECT j.value AS tag, count(DISTINCT s.memory_id) AS n FROM memory_search s, json_each(json_extract(s.metadata,'$.tags')) j WHERE s.status='active' GROUP BY j.value").all() as any[])
                            map.set(String(tr.tag), Number(tr.n));
                        snapshot.activeTagCounts = map;
                    }
                    const globalTagCount = snapshot?.activeTagCounts?.get(topic);
                    if (globalTagCount !== undefined && globalTagCount < 3) {
                        topicCounts.set(topic, globalTagCount);
                    } else {
                        let eCache: Map<string, number> | undefined;
                        if (snapshot) {
                            eligibleTopicKey ??= hash([eligible.sql, eligible.params]);
                            snapshot.eligibleTopicCounts ??= new Map();
                            eCache = snapshot.eligibleTopicCounts.get(eligibleTopicKey);
                            if (!eCache) {
                                if (snapshot.eligibleTopicCounts.size >= 16) snapshot.eligibleTopicCounts.clear();
                                eCache = new Map();
                                snapshot.eligibleTopicCounts.set(eligibleTopicKey, eCache);
                            }
                        }
                        const cachedCount = eCache?.get(topic);
                        if (cachedCount !== undefined) {
                            topicCounts.set(topic, cachedCount);
                        } else {
                            const count = Number((db.prepare(`SELECT count(*) n FROM (SELECT 1 FROM memory_search s WHERE ${eligible.sql} AND EXISTS(SELECT 1 FROM json_each(json_extract(s.metadata,'$.tags')) WHERE value=?) LIMIT 3)`).get(...eligible.params, topic) as any).n);
                            eCache?.set(topic, count);
                            topicCounts.set(topic, count);
                        }
                    }
                }
                candidates.get(id)!.specificTopic = !(sourceLabel && (topicCounts.get(topic) ?? 0) >= 3);
            }
        };
        const candidate = (id: string) => {
            if (!candidates.has(id)) hydrateCandidates([id]);
            return candidates.get(id)!;
        };
        const hit = (c: Candidate, id: number, p: number) => { const hits = new Map(c.hits); hits.set(id, Math.max(hits.get(id) ?? -Infinity, p)); c.hits = [...hits].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 2); };
        const reason = (c: Candidate, r: string) => { if (!c.reasons.includes(r))
            c.reasons.push(r); };
        const chunkCache=new Map<number,any>();
        const readChunks=(id:string,ids:number[])=>{
            const missing=ids.filter(cid=>!chunkCache.has(cid));let read=0;
            if(missing.length){
                const rows=db.prepare('SELECT id,memory_id,start,end,text FROM memory_chunks WHERE memory_id=? AND revision=(SELECT revision FROM memory_search WHERE memory_id=?) AND id IN (SELECT value FROM json_each(?)) ORDER BY start').all(id,id,JSON.stringify(missing)) as any[];
                read=rows.length;for(const row of rows)chunkCache.set(row.id,row);
            }
            return {rows:ids.map(cid=>chunkCache.get(cid)).filter(row=>row&&(row.memory_id===undefined||row.memory_id===id)).sort((a,b)=>a.start-b.start),read};
        };
        const prefetchChunks = (targetCandidates: Iterable<Candidate>) => {
            if (resolved !== 'focused') return;
            const missingSet = new Set<number>();
            for (const c of targetCandidates) {
                const signature = JSON.stringify(c.hits.map(h => h[0]));
                if (c.answer?.checked === signature) continue;
                for (const [cid] of c.hits) if (!chunkCache.has(cid)) missingSet.add(cid);
            }
            if (!missingSet.size) return;
            const rankingStarted = performance.now();
            const previousStage = profileTrace?.current;
            if (profileTrace) profileTrace.current = 'ranking';
            const rows = db.prepare('SELECT c.id,c.memory_id,c.start,c.end,c.text FROM memory_chunks c JOIN memory_search s ON s.memory_id=c.memory_id AND c.revision=s.revision WHERE c.id IN (SELECT value FROM json_each(?)) ORDER BY c.start').all(JSON.stringify([...missingSet])) as any[];
            d.ranking_chunk_rows_read += rows.length;
            for (const row of rows) chunkCache.set(row.id, row);
            if (profileTrace) { profileTrace.current = previousStage!; profileTrace.add('ranking', performance.now() - rankingStarted); }
        };
        const queryTerms=input.query?focusTerms(input.query):[], termWeights=new Map<string,number>(),references=resolved==='focused'?referenceEvidence(input.query??''):undefined,
            supportReq:SupportRequirement|undefined=resolved==='focused'&&input.query?supportRequirements(input.query):undefined;
        const queryDecisionIntent = decisionIntent(input);
        const queryIdentifiers=identifiers(input.query??'').filter(id=>input.exact_only||!/^20\d{2}$/.test(id)||queryTerms.length===1);
        const termCache = resolved === 'focused' && snapshot ? getChunkTermCache(ctx.db, snapshot.stamp) : undefined;
        let salientTerms: string[] = [], topSalientTerms: string[] = [];
        if(resolved==='focused'&&input.query) {
            const total=snapshot!.chunks??=Number(db.prepare('SELECT count(*) n FROM memory_chunks').get()!.n);
            for(const r of db.prepare('SELECT term,doc FROM temp.recall_vocab WHERE term IN (SELECT value FROM json_each(?))').all(JSON.stringify(queryTerms)) as any[])
                termWeights.set(r.term,Math.log(1+total/(1+r.doc)));
            salientTerms=queryTerms.filter(t=>t.length>=2&&!salienceScaffolding.has(t)&&termWeights.has(t)).sort((a,b)=>termWeights.get(b)!-termWeights.get(a)!);
            const salientWeight=salientTerms.length?termWeights.get(salientTerms[0])!:Infinity;
            topSalientTerms=salientTerms.filter(t=>termWeights.get(t)!>=salientWeight*.85);
        }
        const analyze = (c: Candidate) => {
            if (resolved!=='focused') return;
            const signature=JSON.stringify(c.hits.map(h=>h[0]));
            if (c.answer?.checked===signature) return;
            const rankingStarted=performance.now();
            const previousStage=profileTrace?.current;if(profileTrace)profileTrace.current='ranking';
            const meta=analysisMetadata.get(c.id)??db.prepare("SELECT json_extract(metadata,'$.title') title,json_extract(metadata,'$.verification.basis') basis,json_extract(metadata,'$.verification.status') status,json_extract(metadata,'$.decision_state') decision_state FROM memory_search WHERE memory_id=?").get(c.id) as any;
            const loaded=readChunks(c.id,c.hits.map(h=>h[0])),chunks=loaded.rows;
            d.ranking_chunk_rows_read+=loaded.read;
            const chunkBody=chunks.map(r=>r.text).join('\n'),text=chunkBody?meta.title+'\n'+chunkBody:String(meta.title);
            const hitIds = c.hits.length > 1 ? [...c.hits.map(h => h[0])].sort((a, b) => a - b).join(',') : String(c.hits[0]?.[0] ?? '');
            const termKey=`${c.id}:${hitIds}`;
            let words=termCache?.get(termKey);
            if(words){
                termCache!.delete(termKey);
                termCache!.set(termKey,words);
            } else {
                words=new Set(terms(text));
                if(termCache){if(termCache.size>=1024)termCache.delete(termCache.keys().next().value!);termCache.set(termKey,words);}
            }
            const qt=queryTerms;
            // Match Han compounds inside a single segmented word (never across word boundaries).
            const termHit=(t:string)=>hasTerm(words,t);
            const fallbackWeight=Math.log(2+Number((progress.vectorRank??0)+32));
            const denominator=qt.reduce((n,t)=>n+(termWeights.get(t)??fallbackWeight),0);
            const coverage=denominator?qt.filter(termHit).reduce((n,t)=>n+(termWeights.get(t)??fallbackWeight),0)/denominator:0;
            const state=declaredFactState(meta.decision_state??undefined)??factState(chunkBody,meta.basis,meta.status==='disputed');
            const alignment=queryDecisionIntent==='unknown'?0:state===queryDecisionIntent?1:state==='unknown'?0:state==='disputed'?-.35:-1;
            const salientMatches=topSalientTerms.filter(termHit).length;
            const refs=references!(text,words);
            // Preserve semantic paraphrases and accessible cross-project context. A partial
            // generic filename alone cannot support the rest of a specific reference query.
            const referenceBackground=refs.count>0&&(refs.coverage<.5&&!(refs.subjectCoverage>=.6&&salientMatches>0)
                // A ubiquitous provenance path cannot answer the rest of a question.
                // Retain the neighbor, but require local subject evidence for support.
                || !c.specificTopic&&refs.subjectCount>=3&&refs.subjectCoverage<.3&&salientMatches===0);
            const support=supportReq?supportAssessment(supportReq,text,words,{exact:c.exact,coverage,cosine:c.cosine??0,
                threshold:config.evidence_threshold,referenceBackground,subjectCoverage:refs.subjectCoverage}):undefined;
            c.answer={state,coverage,alignment,checked:signature,salient:salientMatches>0,subjectMatches:salientTerms.filter(termHit).length,referenceBackground,support};
            if(profileTrace){profileTrace.current=previousStage!;profileTrace.add('ranking',performance.now()-rankingStarted);}
        };
        const persisted=new Map<string,string>();
        let lastPersistBroad = resolved === 'broad';
        const persist = () => {
            const broadNow = resolved === 'broad';
            const targets: Candidate[] = [];
            if (broadNow !== lastPersistBroad) {
                lastPersistBroad = broadNow;
                for (const c of candidates.values()) targets.push(c);
            } else {
                for (const id of dirty) {
                    const c = candidates.get(id);
                    if (c) targets.push(c);
                }
            }
            dirty.clear();
            if (!targets.length) return;
            prefetchChunks(targets);
            for (const c of targets) {
                analyze(c);
                assess(c, config, broadNow, progress);
                if(c.graphPath&&c.admitted&&!c.answer?.referenceBackground)c.base+=graphBonus(c.graphPath);
                const data=JSON.stringify(c);if(persisted.get(c.id)===data)continue;
                state!.db.prepare(`INSERT INTO candidates(q,id,data,base,admitted,project,topic,period,source) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(q,id) DO UPDATE SET data=excluded.data,base=excluded.base,admitted=excluded.admitted`).run(q, c.id, data, c.base, Number(c.admitted), c.project, c.topic, c.period, c.source);
                persisted.set(c.id,data);
            }
        };
        const graphTerms=graphState?terms(input.query!):[];
        const graphReferences=graphState?referenceEvidence(input.query!):undefined;
        const considerGraph=(path:GraphPath)=>{
            const ref=destination(path);
            if(state!.db.prepare('SELECT 1 FROM candidates WHERE q=? AND id=? AND emitted IS NOT NULL').get(q,ref.memory_id))return;
            const title=String(db.prepare("SELECT json_extract(metadata,'$.title') title FROM memory_search WHERE memory_id=?").get(ref.memory_id)?.title??'');
            const vector=queryVector&&retrievalMode!=='lexical_degraded'?queryVector:null;
            const rows=db.prepare(`SELECT c.id,c.start,c.end,c.text,${vector?'vec_distance_cosine((SELECT embedding FROM memory_vec WHERE chunk_id=c.id),?)':'NULL'} distance
                FROM memory_chunks c WHERE c.memory_id=? AND c.revision=? ORDER BY c.id LIMIT 8`)
                .all(...(vector?[vector]:[]),ref.memory_id,ref.revision);
            d.ranking_chunk_rows_read+=rows.length;
            const ranked=rows.map(row=>{
                const text=title+'\n'+row.text,words=new Set(terms(text));
                const coverage=graphTerms.length?graphTerms.filter(t=>words.has(t)).length/graphTerms.length:0;
                const cosine=row.distance===null?0:1-Number(row.distance);
                const refs=graphReferences!(text,words);
                return {row,coverage,cosine,reference:refs.count===0||refs.coverage>=.5};
            }).filter(c=>c.reference&&(c.coverage>=.6||c.cosine>=config.evidence_threshold||
                c.cosine>=config.semantic_threshold&&c.coverage>=.2))
              .sort((a,b)=>b.coverage+b.cosine-a.coverage-a.cosine||Number(a.row.id)-Number(b.row.id));
            if(!ranked.length)return;
            const best=ranked[0],existed=candidates.has(ref.memory_id),original=candidate(ref.memory_id);
            const c:Candidate={...original,reasons:[...original.reasons],hits:[...original.hits],graphPath:path};
            c.coverage=Math.max(c.coverage,best.coverage);
            c.cosine=Math.max(c.cosine??0,best.cosine);
            chunkCache.set(Number(best.row.id),best.row);
            hit(c,Number(best.row.id),Math.max(best.cosine,.02+best.coverage*.1));
            analyze(c);
            assess(c,config,resolved==='broad',progress);
            if(!c.admitted || c.answer?.referenceBackground || (c.answer?.alignment??0)<0) {
                if(!existed)candidates.delete(ref.memory_id);
                return;
            }
            reason(c,'graph');
            candidates.set(ref.memory_id,c);
            dirty.add(ref.memory_id);
            graphAccepted++;
        };
        if (state && !savedPage) {
            do {
                const k = Math.min(progress.batch, config.page_candidate_budget - work);
                if (k < 1)
                    break;
                if (!progress.vectorDone)
                    try {
                        const rows = db.prepare(`SELECT chunk_id,distance FROM memory_vec WHERE embedding MATCH ? AND k=? AND distance<=? AND chunk_id IN (SELECT c.id FROM memory_chunks c JOIN memory_search s ON s.memory_id=c.memory_id WHERE ${eligible.sql} AND c.revision=s.revision AND c.profile_id=s.profile_id AND ${exclusion('vector')}) ORDER BY distance`).all(queryVector!, Math.min(k, 4096), 1 - config.semantic_threshold, ...eligible.params, ...excluded('vector')) as any[];
                        d.vector_queries++;
                        d.vector_rows_returned += rows.length;
                        work += rows.length;
                        const owners = new Map((db.prepare('SELECT id,memory_id FROM memory_chunks WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(rows.map(r => r.chunk_id))) as any[]).map(r => [r.id, r.memory_id]));
                        hydrateCandidates([...owners.values()]);
                        const batch = new Set<string>();
                        for (const r of rows) {
                            const id = owners.get(r.chunk_id)!;
                            dirty.add(id);
                            if (!batch.has(id)) {
                                batch.add(id);
                                const c = candidate(id);
                                c.cosine = Math.max(c.cosine ?? -1, 1 - r.distance);
                                const rank = ++progress.vectorRank;
                                c.rrf += 1 / (60 + rank);
                                if (rank <= 20)
                                    c.head += 1 / (60 + rank);
                                reason(c, 'semantic');
                            }
                            hit(candidate(id), r.chunk_id, 1 - r.distance);
                        }
                        for (const id of batch)
                            seen('vector', id);
                        if (rows.length < k)
                            progress.vectorDone = true;
                    }
                    catch (e) {
                        retrievalMode = 'lexical_degraded';
                        warnings.push(e instanceof MemoryError ? e.code : 'VECTOR_INDEX_UNAVAILABLE');
                        progress.vectorDone = true;
                        progress.ftsDone = false;
                        progress.idDone = !identifiers(input.query!).length;
                    }
                if (!progress.ftsDone && work < config.page_candidate_budget) {
                    const fq = ftsQuery(input.query!);
                    if (!fq)
                        progress.ftsDone = true;
                    else {
                        const n = Math.min(k, config.page_candidate_budget - work), rows = db.prepare(`SELECT chunk_id,memory_id,terms,bm25(chunk_fts) rank FROM chunk_fts WHERE chunk_fts MATCH ? AND chunk_id IN (SELECT c.id FROM memory_chunks c JOIN memory_search s ON s.memory_id=c.memory_id WHERE ${eligible.sql} AND c.revision=s.revision AND c.profile_id=s.profile_id AND ${exclusion('fts')}) ORDER BY rank,chunk_id LIMIT ?`).all(fq, ...eligible.params, ...excluded('fts'), n) as any[];
                        work += rows.length;
                        hydrateCandidates(rows.map(r => r.memory_id));
                        const qt = terms(input.query!), batch = new Set<string>();
                        for (const r of rows) {
                            dirty.add(r.memory_id);
                            const c = candidate(r.memory_id), words = new Set<string>(r.terms.split(' ')), coverage = qt.length ? qt.filter(t => hasTerm(words, t)).length / qt.length : 0;
                            c.coverage = Math.max(c.coverage, coverage);
                            if (!batch.has(r.memory_id)) {
                                batch.add(r.memory_id);
                                const rank = ++progress.ftsRank;
                                c.rrf += .125 * Math.max(.1, coverage) / (60 + rank);
                                if (rank <= 20)
                                    c.head += .125 / (60 + rank);
                                reason(c, coverage >= .6 ? 'lexical' : 'lexical_weak');
                            }
                            hit(c, Number(r.chunk_id), .02 + coverage * .1);
                        }
                        for (const id of batch)
                            seen('fts', id);
                        if (rows.length < n)
                            progress.ftsDone = true;
                    }
                }
                if (!progress.idDone && work < config.page_candidate_budget) {
                    const n = Math.min(k, config.page_candidate_budget - work), rows = db.prepare(`WITH matches AS MATERIALIZED (SELECT i.* FROM chunk_identifiers i JOIN memory_chunks c ON c.id=i.chunk_id JOIN memory_search s ON s.memory_id=i.memory_id WHERE i.identifier IN (SELECT value FROM json_each(?)) AND ${eligible.sql} AND c.revision=s.revision AND c.profile_id=s.profile_id AND ${exclusion('identifier')}), per_identifier AS (SELECT memory_id,identifier,max(weight) weight FROM matches GROUP BY memory_id,identifier),totals AS (SELECT memory_id,sum(weight) exact FROM per_identifier GROUP BY memory_id) SELECT t.*,(SELECT chunk_id FROM matches h WHERE h.memory_id=t.memory_id ORDER BY weight DESC,chunk_id LIMIT 1) chunk_id FROM totals t ORDER BY exact DESC,memory_id LIMIT ?`).all(JSON.stringify(resolved==='broad'?identifiers(input.query!):queryIdentifiers), ...eligible.params, ...excluded('identifier'), n) as any[];
                    work += rows.length;
                    hydrateCandidates(rows.map(r => r.memory_id));
                    for (const r of rows) {
                        dirty.add(r.memory_id);
                        const c = candidate(r.memory_id);
                        c.exact = r.exact;
                        reason(c, 'identifier');
                        hit(c, r.chunk_id, 2 + r.exact);
                        seen('identifier', r.memory_id);
                    }
                    if (rows.length < n)
                        progress.idDone = true;
                }
                if (!progress.anchors) {
                    const initial = [...candidates.values()].sort((a, b) => Number(a.requiresCheck) - Number(b.requiresCheck) || (b.head + Math.min(b.exact, 3) * .01) - (a.head + Math.min(a.exact, 3) * .01) || a.id.localeCompare(b.id));
                    progress.anchors = initial.filter(c => c.head > 0 || c.exact > 0).slice(0, 5).map(c => c.id);
                    const counts = new Map<string, number>();
                    for (const c of initial)
                        for (const t of c.matchedTags)
                            counts.set(t, (counts.get(t) ?? 0) + 1);
                    const smallest = Math.min(...counts.values());
                    progress.hints = [...counts].filter(([, n]) => n <= smallest * 3).map(([t]) => t);
                    progress.hasIdentifiers=initial.some(c=>c.exact>0);
                    prefetchChunks(initial);
                    for(const c of initial)analyze(c);
                    progress.identifierTopics=[...new Set(initial.filter(c=>c.exact>0&&(!c.answer||['unknown','implemented'].includes(c.answer.state))).map(c=>c.topic))];
                    progress.peak = Math.max(0, ...initial.map(c => c.cosine ?? 0));
                    // Coherent topical families recover indirect decisions as well as explicit preferences.
                    // Inference uses only strong early evidence across multiple contexts, never a user profile.
                    const strong = initial.filter(c => (c.cosine ?? 0) >= config.evidence_threshold).slice(0, 8), families = new Map<string, Candidate[]>();
                    for (const c of strong)
                        if (c.family)
                            families.set(c.family, [...(families.get(c.family) ?? []), c]);
                    progress.family = [...families].find(([, cs]) => cs.length >= 3 && cs.length / Math.max(1, strong.length) >= .6 && new Set(cs.map(c => c.project + c.period)).size >= 3)?.[0] ?? null;
                }
                persist();
                // Auto uses intent plus a multi-facet candidate distribution, never query length.
                if (!input.mode || input.mode === 'auto') {
                    const sample = [...candidates.values()].filter(c => c.admitted);
                    if (!identifiers(input.query!).length && sample.length >= 4 && sample.filter(c => c.kind === 'preference').length / sample.length >= .6 && new Set(sample.map(c => c.project + c.period + c.topic)).size >= 3)
                        resolved = 'broad';
                }
                if(graphReader && graphState && !graphAttempted) {
                    const baseDone=progress.vectorDone&&progress.ftsDone&&progress.idDone;
                    const seeds=[...candidates.values()].filter(c=>c.admitted&&!c.graphPath&&!c.answer?.referenceBackground&&
                        (c.exact>0||c.coverage>=.6||(c.cosine??0)>=config.evidence_threshold))
                        .sort((a,b)=>b.base-a.base||a.id.localeCompare(b.id)).slice(0,GRAPH_SEEDS);
                    readGraph(()=>graphReader!.seed(graphState!,seeds.map(c=>c.id),baseDone));
                    graphAttempted=graphState.seeded;
                    graphExamined=readGraph(()=>graphReader!.walk(graphState!,Math.min(GRAPH_PAGE_WORK,config.page_candidate_budget-work),
                        start+config.page_time_budget_ms,considerGraph));
                    work+=graphExamined;
                    if(graphAccepted)persist();
                }
                progress.batch = Math.min(256, progress.batch * 2);
                const count = state.db.prepare(`SELECT count(*) n,count(DISTINCT project||topic||period) facets FROM candidates WHERE q=? AND emitted IS NULL AND admitted=1 ${input.exact_only ? 'AND json_extract(data,\'$.exact\')>0' : ''}`).get(q) as any;
                // A sparse relevant yield is a per-page stopping suggestion, never exhaustion.
                lowGain = count.n > 0 && candidates.size >= 16 && count.n / candidates.size < .25;
                if (lowGain)
                    break;
                if (resolved === 'focused' && count.n >= Math.min(request.limit ?? input.limit ?? 8, config.page_item_limit))
                    break;
                if (resolved === 'broad' && count.n >= Math.min(request.limit ?? input.limit ?? 32, config.page_item_limit) && (count.facets >= 3 || Boolean(request.limit ?? input.limit)))
                    break;
            } while (!(progress.vectorDone && progress.ftsDone && progress.idDone) && work < config.page_candidate_budget && performance.now() - start < config.page_time_budget_ms);
            if(graphState?.neighborLimited)warnings.push('GRAPH_NEIGHBOR_LIMIT');
            if(graphState?.dependencyLimited)warnings.push('GRAPH_DEPENDENCY_LIMIT');
            if(graphState?.stale)warnings.push('GRAPH_STALE');
            progress.warnings = [...new Set(warnings)];
        }
        let options = { limit: request.limit ?? input.limit ?? (resolved === 'focused' ? 8 : config.page_item_limit), token_budget: Math.min(request.token_budget ?? input.token_budget ?? config.response_token_budget, config.response_token_budget), max_bytes: Math.min(request.max_bytes ?? input.max_bytes ?? config.page_response_bytes, config.page_response_bytes), view: request.view ?? input.view ?? 'chunks', detail: request.detail ?? input.detail ?? 'full' };
        if (savedPage) {
            const prior = parse(savedPage.options);
            const priorDetail = prior.detail ?? 'full';
            for (const key of ['limit', 'token_budget', 'max_bytes', 'view'] as const)
                if (request[key] !== undefined && options[key] !== prior[key])
                    throw new MemoryError('CURSOR_PAGE_OPTIONS_MISMATCH');
            if (request.detail !== undefined && options.detail !== priorDetail)
                throw new MemoryError('CURSOR_PAGE_OPTIONS_MISMATCH');
            if (prior.max_bytes > config.page_response_bytes || prior.token_budget > config.response_token_budget || parse(savedPage.ids).length > config.page_item_limit)
                throw new MemoryError('CURSOR_PAGE_BUDGET_CHANGED');
            options = { ...prior, detail: priorDetail };
            d.cache_replay = true;
        }
        else if (request.cursor && request.detail !== undefined && options.detail !== (input.detail ?? 'full'))
            throw new MemoryError('CURSOR_PAGE_OPTIONS_MISMATCH');
        traceBudget=options.max_bytes;
        let pool: Candidate[] = [], selected: string[] = [], contextPriority=false;
        let subjectLeader: string | undefined;
        if (request.versions)
            selected = [...versions.keys()];
        else if (request.ids)
            selected = request.ids;
        else if (savedPage) {
            pool = parse(savedPage.ids);
            selected = pool.map(c => c.id);
        }
        else {
            const extra = input.exact_only ? "AND json_extract(data,'$.exact')>0" : '', sql = resolved === 'broad' ? `WITH diverse AS (SELECT *,row_number() OVER(PARTITION BY project,topic,period ORDER BY base DESC,id) facet_rank FROM candidates WHERE q=? AND emitted IS NULL AND admitted=1 ${extra}) SELECT data FROM diverse ORDER BY facet_rank,base DESC,id LIMIT ?` : `SELECT data FROM candidates WHERE q=? AND emitted IS NULL AND admitted=1 ${extra} ORDER BY base DESC,id LIMIT ?`;
            pool = (state!.db.prepare(sql).all(q, config.page_candidate_budget) as any[]).map(r => parse(r.data));
            if (!pool.length && (resolved==='broad'||channel==='lexical'||retrievalMode==='lexical_degraded')) {
                pool = (state!.db.prepare(`SELECT data FROM candidates WHERE q=? AND emitted IS NULL ${input.exact_only ? 'AND json_extract(data,\'$.exact\')>0' : ''} ${graphState?"AND json_extract(data,'$.graphPath') IS NULL":''} ORDER BY base DESC,id LIMIT 1`).all(q) as any[]).map(r => parse(r.data));
            }
            // Quality anchor: score the leading relevance prefix with the v0.3 window.
            // This limits scoring contributions for five leading positions, never candidate discovery.
            const graphRanked=pool.some(c=>c.graphPath);
            const anchors = (resolved==='broad'||answerIntent(input.query??'')==='unknown') && page === 0 && !graphRanked ? (progress.anchors as string[]).map(id => pool.find(c => c.id === id)).filter((c): c is Candidate => !!c) : [];
            if (resolved === 'broad') {
                const counts = new Map<string, number>();
                for (const facet of ['project', 'topic', 'period', 'source'] as const) {
                    const keys = [...new Set(pool.map(c => c[facet]))];
                    for (const r of state!.db.prepare(`SELECT ${facet} value,count(*) n FROM candidates WHERE q=? AND emitted IS NOT NULL AND ${facet} IN (SELECT value FROM json_each(?)) GROUP BY ${facet}`).all(q, JSON.stringify(keys)) as any[])
                        counts.set(facet + ':' + r.value, r.n);
                }
                // Preserve the leading relevance prefix; diversify the remaining evidence, not facts away.
                pool = pool.filter(c => !anchors.some(a => a.id === c.id));
                const sorted: Candidate[] = [...anchors];
                for (const c of sorted)
                    for (const f of ['project', 'topic', 'period', 'source'] as const)
                        counts.set(f + ':' + c[f], (counts.get(f + ':' + c[f]) ?? 0) + 1);
                const pickLimit = Math.max(0, Math.min(config.page_item_limit, request.limit ?? input.limit ?? config.page_item_limit) - sorted.length);
                const entries = pool.map(c => ({
                    c,
                    pk: 'project:' + c.project,
                    tk: 'topic:' + c.topic,
                    dk: 'period:' + c.period,
                    sk: 'source:' + c.source,
                }));
                for (let picked = 0; picked < pickLimit && entries.length > 0; picked++) {
                    let bestIdx = 0;
                    let best = entries[0];
                    let bestScore = best.c.base * (1 + .18 * (1 / (1 + (counts.get(best.pk) ?? 0)) + 1 / (1 + (counts.get(best.tk) ?? 0)) + 1 / (1 + (counts.get(best.dk) ?? 0)) + 1 / (1 + (counts.get(best.sk) ?? 0))) / 4);
                    for (let i = 1; i < entries.length; i++) {
                        const cur = entries[i];
                        const reqDiff = Number(cur.c.requiresCheck) - Number(best.c.requiresCheck);
                        if (reqDiff > 0) continue;
                        const curScore = cur.c.base * (1 + .18 * (1 / (1 + (counts.get(cur.pk) ?? 0)) + 1 / (1 + (counts.get(cur.tk) ?? 0)) + 1 / (1 + (counts.get(cur.dk) ?? 0)) + 1 / (1 + (counts.get(cur.sk) ?? 0))) / 4);
                        if (reqDiff < 0 || curScore > bestScore || (curScore === bestScore && cur.c.id.localeCompare(best.c.id) < 0)) {
                            bestIdx = i;
                            best = cur;
                            bestScore = curScore;
                        }
                    }
                    const last = entries.pop()!;
                    if (bestIdx < entries.length) entries[bestIdx] = last;
                    sorted.push(best.c);
                    counts.set(best.pk, (counts.get(best.pk) ?? 0) + 1);
                    counts.set(best.tk, (counts.get(best.tk) ?? 0) + 1);
                    counts.set(best.dk, (counts.get(best.dk) ?? 0) + 1);
                    counts.set(best.sk, (counts.get(best.sk) ?? 0) + 1);
                }
                for (const rem of entries) sorted.push(rem.c);
                pool = sorted;
            }
            else if (anchors.length)
                pool = [...anchors, ...pool.filter(c => !anchors.some(a => a.id === c.id))];
            // Do not override fact-state ranking or reorder ordinary current evidence.
            const leaderBeforeSort=pool[0];
            contextPriority=resolved==='focused'&&answerIntent(input.query??'')==='unknown'&&pool.some(c=>c.requiresCheck&&directEvidence(c,config.evidence_threshold));
            if(resolved==='focused')pool.sort((a,b)=>(contextPriority?Number(directEvidence(b,config.evidence_threshold))-Number(directEvidence(a,config.evidence_threshold)):0)||Number(Boolean(a.answer?.referenceBackground))-Number(Boolean(b.answer?.referenceBackground)));
            if (resolved === 'focused' && page === 0 && !input.exact_only && answerIntent(input.query!) === 'unknown' && pool.length > 1) {
                const first = pool[0];
                const minimumCoverage = Math.max(.7, Math.max(first.coverage, first.answer?.coverage ?? 0) + .2);
                const index = pool.findIndex(c => !c.answer?.referenceBackground && c.answer?.salient && subjectCoverage(c) >= minimumCoverage);
                if (index > 0) {
                    const [stronger] = pool.splice(index, 1);
                    subjectLeader = stronger.id;
                    pool.unshift(stronger);
                }
            }
            if (!subjectLeader && resolved === 'focused' && page === 0 && !input.exact_only && leaderBeforeSort?.answer?.referenceBackground && !pool[0]?.answer?.referenceBackground && pool[0]?.answer?.salient)
                subjectLeader = pool[0].id;
            selected = pool.map(c => c.id);
            if (resolved === 'focused' && !(request.limit ?? input.limit) && pool.length > 1) {
                const a = pool[0], b = pool[1], gap = a.base > 0 ? (a.base - b.base) / a.base : 0;
                if (a.admitted && directEvidence(a, config.evidence_threshold) && (a.exact > 0 || a.reasons.length >= 2) && (gap > .25 || ((a.cosine ?? 0) - (b.cosine ?? 0) >= .18 && (a.cosine ?? 0) >= config.evidence_threshold + .1 && a.coverage >= .6)) && (b.cosine ?? 0) < config.evidence_threshold && b.coverage < .6)
                    selected = selected.slice(0, 1);
            }
        }
        const flags = new Map<string,number>(),prunedVersions=[];
        if (request.versions) {
            const visible = db.prepare(`SELECT v.revision,v.body_state,s.revision current_revision,
                json_extract(coalesce(v.body,v.pruned_context),'$.valid_for') valid_for,
                json_extract(coalesce(v.body,v.pruned_context),'$.subject_id') subject_id,
                json_extract(coalesce(v.body,v.pruned_context),'$.context_key') context_key,
                json_extract(coalesce(v.body,v.pruned_context),'$.decision_state') decision_state,
                json_extract(coalesce(v.body,v.pruned_context),'$.valid_time') valid_time
                FROM memory_version_bodies v JOIN memory_search s ON s.memory_id=v.memory_id
                WHERE v.memory_id=? AND v.revision=? AND ${eligible.sql}
                AND NOT EXISTS(SELECT 1 FROM tombstones t WHERE t.id=v.memory_id OR t.content_hash=v.content_hash)
                AND NOT EXISTS(SELECT 1 FROM revoked_version_hashes h WHERE h.content_hash=v.content_hash)`);
            for (const [key,ref] of versions) {
                const row = visible.get(ref.memory_id,ref.revision,...eligible.params);
                if (!row) continue;
                if (input.subject_id!==undefined && row.subject_id!==input.subject_id ||
                    input.context_key!==undefined && row.context_key!==input.context_key)continue;
                const valid = parse(String(row.valid_for ?? '{}'),true);
                if (input.decision_state && row.decision_state!==input.decision_state) continue;
                if (input.as_of && !coversEffectiveTime(parse(String(row.valid_time ?? '{}'),true),effectiveAt)) continue;
                const keys = ['branch','commit','environment'] as const;
                if (keys.some(k=>valid[k] && input.context[k] && valid[k]!==input.context[k])) continue;
                if(row.body_state==='pruned') {
                    prunedVersions.push(ref);
                    continue;
                }
                flags.set(key,Number(row.revision!==row.current_revision ||
                    valid.expires_at && Date.parse(valid.expires_at)<=Date.now() ||
                    keys.some(k=>valid[k] && !input.context[k])));
            }
        } else {
            for (const row of db.prepare(`SELECT s.memory_id,(s.branch IS NOT NULL AND ? IS NULL OR s.commit_ref IS NOT NULL AND ? IS NULL OR s.environment IS NOT NULL AND ? IS NULL) requires_check FROM memory_search s WHERE ${eligible.sql} AND s.memory_id IN (SELECT value FROM json_each(?))`).all(input.context.branch ?? null, input.context.commit ?? null, input.context.environment ?? null, ...eligible.params, JSON.stringify(selected)))
                flags.set(String(row.memory_id),Number(row.requires_check));
        }
        if (savedPage && selected.some(id => !flags.has(id)))
            throw new MemoryError('CURSOR_STALE');
        if (state && !savedPage)
            for (const id of selected)
                if (!flags.has(id))
                    state.db.prepare('DELETE FROM candidates WHERE q=? AND id=?').run(q, id);
        selected = selected.filter(id => flags.has(id));
        if (!savedPage && !request.versions) {
            const ranked=contextPriority?new Map(pool.map(c=>[c.id,c])):null;
            selected.sort((a, b) => Number(b === subjectLeader) - Number(a === subjectLeader)
                || (ranked ? Number(directEvidence(ranked.get(b),config.evidence_threshold))-Number(directEvidence(ranked.get(a),config.evidence_threshold)) : 0) || Number(flags.get(a)) - Number(flags.get(b)));
        }
        d.candidate_ids = state ? Number((state.db.prepare('SELECT count(*) n FROM candidates WHERE q=?').get(q) as any).n) : selected.length;
        d.candidates_ranked = selected.length;
        const isCompact = options.detail === 'compact' && options.view === 'evidence' && !expansion;
        const draftPlan = { mode: expansion ?? resolved, assessment: 'heuristic', view: options.view, ...(isCompact && { detail: 'compact' }), stop_reason: 'page_budget' };
        const plan: any = savedPage ? parse(savedPage.plan) : draftPlan;
        const cachedWarnings = plan.graph_page_warnings;
        const cachedFeedback = plan.feedback;
        delete plan.graph_page_warnings;
        delete plan.feedback;
        if(!savedPage && input.graph)
            plan.graph=graphState?{state:'active',epoch:graphState.epoch,frontier:graphState.frontier.length,
                ...(graphState.learnedAt!==undefined&&{learned:true}),
                limited:graphState.neighborLimited||graphState.dependencyLimited}
                :{state:['GRAPH_DISABLED','GRAPH_EXACT_ONLY'].includes(progress.graphReason)?'disabled':'degraded',reason:progress.graphReason};
        const pageWarnings = cachedWarnings?.initial ?? [...new Set(warnings)];
        const result: any = { items: [], generation: gen, retrieval_mode: retrievalMode, warnings: [...pageWarnings], empty_reason: null, evidence_status: 'none', has_more: false, next_cursor: null, retrieval: cachedWarnings ? {...draftPlan, graph:plan.graph} : plan };
        if(prunedVersions.length) {
            result.pruned_versions=prunedVersions;
            result.warnings.push('VERSION_PRUNED');
        }
        if(state && config.operations.includes('feedback'))
            result.feedback_receipt=savedPage?cachedFeedback?.token:randomUUID();
        // Explicit expansion has no query cursor. Account for continuation IDs in
        // the budget before reading bodies; filtered IDs never enter this list.
        const remainingKey = expansion==='versions'?'remaining_versions':'remaining_ids';
        const expansionRefs = (keys:string[])=>request.versions?keys.map(key=>versions.get(key)!):keys;
        if(expansion&&selected.length)result[remainingKey]=expansionRefs(selected);
        if(profileTrace)profileTrace.add('candidates',Math.max(0,performance.now()-candidateStarted-['index_validation','knn','fts_identifiers','ranking','candidate_sql'].reduce((n,k)=>n+(profileTrace.times[k]??0),0)));
        const materializeStarted=performance.now();if(profileTrace)profileTrace.current='materialization';
        const fitted: string[] = [], candidateMap = new Map(pool.map(c => [c.id, c])), itemTagsMap = new Map<string, string[]>(), itemSubjectCoverage = new Map<string, number>(), itemAnswerState = new Map<string, FactState>();
        let blocked = false;
        const pageKeys = selected.slice(0, Math.min(options.limit, config.page_item_limit));
        const byteLimit = options.max_bytes - (debug ? Math.min(2048, Math.floor(options.max_bytes / 2)) : 0);
        const exactBytes = () => Buffer.byteLength(JSON.stringify(result));
        let estResultBytes = exactBytes();
        let lastWarningsLen = result.warnings.length;
        const fits = (reserve = 256, fastItem?: unknown) => {
            if (fastItem !== undefined && result.warnings.length === lastWarningsLen) {
                const nextEst = estResultBytes + Buffer.byteLength(JSON.stringify(fastItem)) + (result.items.length > 1 ? 1 : 0);
                if (nextEst + reserve + 128 <= byteLimit && estimateTokens(nextEst + reserve + 128) <= options.token_budget) {
                    estResultBytes = nextEst;
                    return true;
                }
            }
            const bytes = exactBytes() + reserve;
            estResultBytes = bytes - reserve;
            lastWarningsLen = result.warnings.length;
            return bytes <= byteLimit && estimateTokens(bytes) <= options.token_budget;
        };
        if (!expansion) {
            const missingIds: number[] = [];
            const seenMissing = new Set<number>();
            const chunkLimit = options.view === 'evidence' ? 1 : 2;
            for (const key of pageKeys) {
                const c = candidateMap.get(key);
                if (!c) continue;
                for (const [cid] of c.hits.slice(0, chunkLimit)) {
                    if (!chunkCache.has(cid) && !seenMissing.has(cid)) {
                        seenMissing.add(cid);
                        missingIds.push(cid);
                    }
                }
            }
            if (missingIds.length) {
                const rows = db.prepare('SELECT c.id,c.memory_id,c.start,c.end,c.text FROM memory_chunks c JOIN memory_search s ON s.memory_id=c.memory_id AND c.revision=s.revision WHERE c.id IN (SELECT value FROM json_each(?)) ORDER BY c.start').all(JSON.stringify(missingIds)) as any[];
                d.chunk_text_rows_read += rows.length;
                for (const row of rows) chunkCache.set(row.id, row);
            }
        }
        for (const key of pageKeys) {
            const ref = versions.get(key), id = ref?.memory_id ?? key;
            const row = ref
                ? db.prepare(`SELECT v.*,v.recorded_at verified_at,s.scope,s.project_id,s.revision current_revision,
                  (SELECT min(revision) FROM memory_versions WHERE memory_id=v.memory_id) history_start_revision,
                  (SELECT count(*) FROM memory_versions WHERE memory_id=v.memory_id) history_version_count
                  FROM memory_version_bodies v JOIN memory_search s ON s.memory_id=v.memory_id WHERE v.memory_id=? AND v.revision=?`).get(id,ref.revision) as any
                : db.prepare(`SELECT s.revision,s.project_id,s.scope,s.profile_id,s.metadata,m.content_hash,m.written_by,m.verified_at${request.ids ? ',m.body' : ''} FROM memory_search s JOIN memories m ON m.id=s.memory_id WHERE s.memory_id=?`).get(id) as any;
            let body: any;
            if (expansion) {
                d.full_body_records_read++;
                d.full_body_bytes_read += Buffer.byteLength(row.body);
                body = parse(row.body);
            }
            else
                body = parse(row.metadata, true);
            const c = candidateMap.get(id), ids = c?.hits.slice(0, options.view === 'evidence' ? 1 : 2).map(h => h[0]) ?? [];
            const loaded=expansion?{rows:[],read:0}:readChunks(id,ids),chunks=loaded.rows;
            d.chunk_text_rows_read += loaded.read;
            const excerpts: any[] = [];
            let snippetSelection='chunk_fallback';
            for (const original of chunks) {
                const window=options.view==='evidence'?evidenceWindow(original.text,input.query??'',200):null;if(window)snippetSelection=window.selection;
                const x=window?{...original,start:original.start+window.start,end:original.start+window.end,text:window.text}:original;
                const last = excerpts.at(-1);
                if (last && x.start <= last.end) {
                    last.text += x.text.slice(Math.max(0, last.end - x.start));
                    last.end = Math.max(last.end, x.end);
                    last.chunk_ids.push(x.id);
                }
                else
                    excerpts.push({ start: x.start, end: x.end, text: x.text, chunk_ids: [x.id] });
            }
            if (expansion)
                excerpts.push({ start: 0, end: body.content.length, text: body.content, chunk_ids: [] });
            if (options.view === 'evidence' && !expansion) {
                for (const e of excerpts) {
                    e.text = e.text.slice(0, 200);
                    e.end = e.start + e.text.length;
                }
                excerpts.splice(1);
            }
            const referenceBackground=resolved==='focused'&&Boolean(c?.answer?.referenceBackground);
            const unknownTime=Boolean(input.as_of && (!body.valid_time?.valid_from || !body.valid_time?.valid_to));
            const declared=declaredFactState(body.decision_state);
            const intent=decisionIntent(input);
            const mismatchedDecision=!expansion && declared!==undefined && intent!=='unknown' && declared!==intent;
            const requiresCheck=flags.get(key) || unknownTime || body.lifecycle==='quarantined' ||
                body.lifecycle==='historical'&&!input.as_of || !coversEffectiveTime(body.valid_time,effectiveAt);
            // The label is issued on the excerpt that is actually delivered, not
            // on the whole chunk. A qualifier or answer sentence cut by the window
            // or budget cannot remain direct.
            const delivered=excerpts.map(e=>e.text).join('\n');
            const finalSupport=supportReq&&!expansion&&c?.answer
                ?supportAssessment(supportReq,delivered,undefined,{exact:c.exact,coverage:c.coverage,
                    cosine:c.cosine??0,threshold:config.evidence_threshold,referenceBackground,
                    subjectCoverage:c.answer.support?.subject_coverage??c.answer.coverage})
                :c?.answer?.support;
            const support=finalSupport;
            const legacySupport=Boolean(c && !referenceBackground && (c.exact > 0 || c.coverage >= .6 || (c.cosine ?? 0) >= config.evidence_threshold));
            const strength = !unknownTime && !mismatchedDecision && (expansion || (support ? support.level==='direct' : legacySupport)) ? 'supported' : 'weak';
            const parsedVerification = verificationSchema.parse(body.verification);
            if (Array.isArray(body.tags)) itemTagsMap.set(id, body.tags);
            const item: any = isCompact
                ? {
                    id, revision: row.revision, project_id: row.project_id, scope: row.scope, kind: body.kind, title: body.title,
                    content: excerpts.map(e => e.text).join('\n…\n'),
                    sources: body.sources.map((src: any) => ({ source_type: src.source_type, uri: src.uri, locator: src.locator, revision_ref: src.revision_ref })),
                    verification: { status: parsedVerification.status, basis: parsedVerification.basis, ...(parsedVerification.reviewer && { reviewer: parsedVerification.reviewer }), ...(parsedVerification.reviewed_at && { reviewed_at: parsedVerification.reviewed_at }) },
                    ...(Object.keys(body.valid_for ?? {}).length && { valid_for: body.valid_for }),
                    applicability: requiresCheck ? 'requires_check' : 'current',
                    evidence_strength: strength,
                    excerpts: excerpts.map(({ start, end }) => ({ start, end })),
                    recall_reason: c?.reasons ?? [ref ? 'version' : 'id'],
                    ...extendedMetadata(body)
                }
                : { id, revision: row.revision, project_id: row.project_id, scope: row.scope, kind: body.kind, title: body.title, written_by: row.written_by, content: excerpts.map(e => e.text).join('\n…\n'), sources: body.sources, verification: parsedVerification, valid_for: body.valid_for ?? {}, applicability: requiresCheck ? 'requires_check' : 'current', evidence_strength: strength, tags: body.tags, record_updated_at: row.verified_at, excerpt: { start: excerpts[0]?.start ?? 0, end: excerpts.at(-1)?.end ?? 0 }, excerpts: excerpts.map(({ text, ...e }) => e), recall_reason: c?.reasons ?? [ref?'version':'id'], ...extendedMetadata(body) };
            if(ref&&(body.scope!==row.scope||body.project_id!==row.project_id))
                item.recorded_ownership={scope:body.scope,project_id:body.project_id};
            const prevWarnings = [...result.warnings];
            if (input.as_of) item.effective_time=unknownTime?'unknown':'matched';
            if (unknownTime && !result.warnings.includes('EFFECTIVE_TIME_UNKNOWN')) result.warnings.push('EFFECTIVE_TIME_UNKNOWN');
            if (ref) Object.assign(item,{recorded_at:row.recorded_at,current_revision:row.current_revision,history_start_revision:row.history_start_revision,
                history_complete:row.history_start_revision===1&&row.history_version_count===row.current_revision,does_not_imply_current:true});
            if (c?.answer) {
                itemAnswerState.set(id, c.answer.state);
                if (!isCompact) item.answer_relevance={state:c.answer.state,assessment:declared===undefined?'local_claim_heuristic':'declared_state',intent};
                if(support) {
                    const adjusted=support.level==='direct'&&(unknownTime||mismatchedDecision)
                        ?{...support,level:'partial' as const,basis:[...support.basis,unknownTime?'unknown_time':'decision_mismatch']}:support;
                    itemSubjectCoverage.set(id, Number(adjusted.subject_coverage.toFixed(3)));
                    if (isCompact) {
                        item.support={level:adjusted.level};
                    } else {
                        const supportView:any={level:adjusted.level,basis:adjusted.basis,subject_coverage:Number(adjusted.subject_coverage.toFixed(3)),
                            entities_covered:adjusted.entities_covered,entities_required:adjusted.entities_required,relation_covered:adjusted.relation_covered};
                        if(adjusted.qualifiers_required){
                            supportView.qualifiers_covered=adjusted.qualifiers_covered;
                            supportView.qualifiers_required=adjusted.qualifiers_required;
                        }
                        if(!adjusted.answer_covered)supportView.answer_covered=false;
                        item.support=supportView;
                    }
                }
            }
            if(c?.graphPath)item.graph_path=readGraph(()=>graphReader!.explain(c.graphPath!));
            if(referenceBackground){item.recall_reason=[...item.recall_reason,'background_only'];if(!result.warnings.includes('REFERENCE_EVIDENCE_MISSING'))result.warnings.push('REFERENCE_EVIDENCE_MISSING');}
            if (options.view==='evidence'&&!expansion&&!isCompact) item.snippet_selection=snippetSelection;
            if (expansion)
                Object.assign(item, { written_by: row.written_by, content_hash: row.content_hash, embedding_profile_id: row.profile_id, derived_from: body.derived_from, author_client: body.author_client, author_session: body.author_session, import_key: body.import_key, relevance: c ? { rrf: c.rrf, cosine: c.cosine, identifier_matches: c.exact } : undefined });
            result.items.push(item);
            if (!fits(256, item)) {
                if (result.items.length > 1) {
                    result.items.pop();
                    result.warnings = prevWarnings.includes('RESPONSE_BUDGET') ? prevWarnings : [...prevWarnings, 'RESPONSE_BUDGET'];
                    break;
                }
                if (!result.warnings.includes('RESPONSE_BUDGET')) result.warnings.push('RESPONSE_BUDGET');
                // Truncate each actual segment; separator characters are not source offsets.
                const shorten = (length: number) => { let remaining = length; const parts: any[] = []; for (const e of excerpts) {
                    if (remaining <= 0)
                        break;
                    let text = e.text.slice(0, remaining);
                    if (/[\uD800-\uDBFF]$/.test(text))
                        text = text.slice(0, -1);
                    if (text)
                        parts.push({ ...e, text, end: e.start + text.length });
                    remaining -= text.length;
                } item.content = parts.map(e => e.text).join('\n…\n'); item.truncated = true; if (isCompact) { item.excerpts = parts.map(({ start, end }) => ({ start, end })); delete item.excerpt; } else { item.excerpts = parts.map(({ text, ...e }) => e); item.excerpt = { start: parts[0]?.start ?? 0, end: parts.at(-1)?.end ?? 0 }; } };
                let lo = 1, hi = excerpts.reduce((n, e) => n + e.text.length, 0), best = 0;
                while (lo <= hi) {
                    const mid = Math.floor((lo + hi) / 2);
                    shorten(mid);
                    if (fits()) {
                        best = mid;
                        lo = mid + 1;
                    }
                    else
                        hi = mid - 1;
                }
                if (!best) {
                    result.items.pop();
                    result.warnings = prevWarnings.includes('RESPONSE_BUDGET') ? prevWarnings : [...prevWarnings, 'RESPONSE_BUDGET'];
                    result[request.versions?'blocked_versions':'blocked_ids'] = expansionRefs([key]);
                    blocked = true;
                    break;
                }
                shorten(best);
                fitted.push(key);
                break;
            }
            fitted.push(key);
        }
        if(expansion){
            const remaining=selected.filter(id=>!fitted.includes(id));
            if(remaining.length){
                result[remainingKey]=expansionRefs(remaining);
                const partialWarning=request.versions?'PARTIAL_VERSION_EXPANSION':'PARTIAL_ID_EXPANSION';
                if(!result.warnings.includes(partialWarning))result.warnings.push(partialWarning);
            }
            else delete result[remainingKey];
            plan.stop_reason=blocked?'item_exceeds_budget':remaining.length?'page_budget':'exhausted';
        }
        if (cachedWarnings) {
            result.warnings = cachedWarnings.final;
            result.retrieval = plan;
        }
        if (!result.items.length || blocked) delete result.feedback_receipt;
        profileTrace?.add('materialization',performance.now()-materializeStarted);
        // Page-level joint support is computed on the materialized items before
        // persisting first-page metadata so cursor page 0 replay stays identical.
        const serializationStarted=performance.now();
        const supportLevels=result.items.map((item:any)=>item.support?.level).filter(Boolean);
        if(supportLevels.length) plan.support={direct:supportLevels.filter((level:string)=>level==='direct').length,
            partial:supportLevels.filter((level:string)=>level==='partial').length,
            missing:supportLevels.filter((level:string)=>level==='missing').length};
        let hasSupported = result.items.some((i: any) => i.evidence_strength === 'supported');
        delete plan.page_support;
        delete result.retrieval.page_support;
        if (!hasSupported && supportReq && !expansion && resolved === 'focused') {
            const pageSupport = pageSupportAssessment(supportReq, result.items, decisionIntent(input), itemTagsMap, itemSubjectCoverage, itemAnswerState);
            if (pageSupport?.level === 'direct') {
                result.retrieval.page_support = pageSupport;
                if (result.retrieval !== plan) plan.page_support = pageSupport;
                if (!fits(128)) {
                    delete result.retrieval.page_support;
                    if (result.retrieval !== plan) delete plan.page_support;
                } else {
                    hasSupported = true;
                }
            }
        }
        const persistStarted=performance.now();
        if (state) {
            if(savedPage)state.db.prepare('UPDATE queries SET expires=? WHERE id=?').run(Date.now() + config.query_ttl_seconds * 1000, q);
            else state.db.prepare('UPDATE queries SET progress=?,resolved=?,retrieval_mode=?,expires=? WHERE id=?').run(JSON.stringify(progress),resolved,retrievalMode,Date.now() + config.query_ttl_seconds * 1000,q);
            const done = progress.vectorDone && progress.ftsDone && progress.idDone && !graphState?.frontier.length;
            if (!savedPage) {
                for(const[ch,ids]of Object.entries(local))if(ids.size)state.db.prepare('INSERT OR IGNORE INTO seen SELECT ?,?,value FROM json_each(?)').run(q,ch,JSON.stringify([...ids]));
                if(fitted.length)state.db.prepare('UPDATE candidates SET emitted=? WHERE q=? AND id IN (SELECT value FROM json_each(?))').run(page,q,JSON.stringify(fitted));
                const pending = Number((state.db.prepare(`SELECT count(*) n FROM candidates WHERE q=? AND emitted IS NULL AND admitted=1 ${input.exact_only ? "AND json_extract(data,'$.exact')>0" : ''}`).get(q) as any).n);
                const more = pending > 0 || !done;
                plan.stop_reason = blocked ? 'item_exceeds_budget' : !result.items.length ? 'insufficient' : !more ? 'exhausted' : lowGain ? 'low_marginal_gain' : !done && work >= config.page_candidate_budget ? 'candidate_budget' : !done && performance.now() - start >= config.page_time_budget_ms ? 'time_budget' : resolved === 'focused' && fitted.length === 1 ? 'low_marginal_gain' : 'page_budget';
                if(!more && plan.graph?.limited && !blocked)plan.stop_reason='graph_limit';
                plan.more_unexamined = !done || Boolean(plan.graph?.limited);
                const coverage = state.db.prepare('SELECT count(DISTINCT project) projects,count(DISTINCT period) periods,count(DISTINCT topic) topics FROM candidates WHERE q=? AND emitted IS NOT NULL').get(q);
                plan.coverage = coverage;
                result.has_more = more;
                result.next_cursor = more ? state.cursor(q, blocked ? page : page + 1) : null;
                if (!blocked) {
                    const graphPage = plan.graph ? {graph_page_warnings:{initial:pageWarnings,final:result.warnings}} : {};
                    const feedback = result.feedback_receipt ? {token:result.feedback_receipt,
                        used:result.items.map((item:any)=>({memory_id:item.id,revision:item.revision}))} : undefined;
                    state.db.prepare('INSERT INTO pages VALUES(?,?,?,?,?)').run(q, page, JSON.stringify(fitted.map(id => candidateMap.get(id))), JSON.stringify(options), JSON.stringify({ ...plan, has_more: more, ...graphPage, feedback }));
                }
            }
            else {
                result.has_more = plan.has_more;
                result.next_cursor = result.has_more ? state.cursor(q, page + 1) : null;
                delete plan.has_more;
            }
        }
        profileTrace?.add('state_persist',performance.now()-persistStarted);
        if(supportLevels.length&&!supportLevels.includes('direct')&&result.retrieval.page_support?.level!=='direct'&&result.has_more&&!result.warnings.includes('DIRECT_EVIDENCE_MISSING'))
            result.warnings.push('DIRECT_EVIDENCE_MISSING');
        result.evidence_status = hasSupported ? 'related_evidence' : 'insufficient';
        result.empty_reason = result.items.length ? null : blocked ? 'item_exceeds_budget' :
            prunedVersions.length?'version_pruned':'no_relevant_evidence';
        d.elapsed_ms = Number((performance.now() - start).toFixed(3));
        const contentBytes = Buffer.byteLength(JSON.stringify(result));
        d.content_estimated_tokens = estimateTokens(contentBytes);
        if (debug) {
            if(graphState)Object.assign(d,{graph_rows_examined:graphExamined,graph_candidates_admitted:graphAccepted,graph_work_budget:GRAPH_PAGE_WORK});
            result.diagnostics = d;
            if (measureDiagnosticsBytes(result, d) > options.max_bytes)
                throw new MemoryError('PAGE_BUDGET_TOO_SMALL');
        } else if (contentBytes > options.max_bytes) {
            throw new MemoryError('PAGE_BUDGET_TOO_SMALL');
        }
        profileTrace?.add('serialization',performance.now()-serializationStarted);
        const packed=ctx.packPage?.(db,config,input,result,{...options,effectiveAt,readAt,taskIds:overlay?.ids});
        if (state && !request.cursor && (result.has_more || result.feedback_receipt)) {
            // Stage and serialize the entire page before reserving the shared writer.
            const saving=performance.now(), initial=state.initialPage(q, Boolean(result.has_more));
            if(authority(config,db)!==auth)throw new MemoryError('CURSOR_SCOPE_CHANGED');
            durable=openState();
            lockState(durable);
            durable.saveInitialPage(initial);
            profileTrace?.add('state_persist',performance.now()-saving);
        }
        ctx.checkpoint?.('recall:state_updated');
        durable?.enforce(q);
        if(authority(config,db)!==auth)throw new MemoryError('CURSOR_SCOPE_CHANGED');
        ctx.checkpoint?.('recall:before_commit');
        db.exec('COMMIT');
        ctx.checkpoint?.('recall:canonical_released');
        const committing=performance.now();durable?.commit();profileTrace?.add('state_persist',performance.now()-committing);
        ctx.checkpoint?.('recall:committed');
        if(profileTrace&&debug){profileTrace.add('total',performance.now()-start);Object.assign(d,{stages_ms:profileTrace.times,state_lock:durable?.timing??{wait_ms:0,held_ms:0,transactions:0},memory:process.memoryUsage()});
            if(Buffer.byteLength(JSON.stringify(result))>options.max_bytes){delete (d as any).stages_ms;delete (d as any).state_lock;delete (d as any).memory;}
            measureDiagnosticsBytes(result,d);
        }
        traceResponse=result;return packed??result;
    }
    catch (e) {
        if (db.isTransaction)
            db.exec('ROLLBACK');
        durable?.rollback();
        if(e instanceof MemoryError && (e.code==='GRAPH_UNAVAILABLE'||e.code==='GRAPH_STALE')) {
            if(request.cursor)throw new MemoryError('CURSOR_GRAPH_CHANGED');
            if(request.graph&&!graphFallback)return retrieve(ctx,request,channel,e.code);
        }
        if(durable && (e instanceof MemoryError && /QUERY_CACHE/.test(e.code) || e instanceof Error && /database or disk is full/i.test(e.message))) {
            try {durable.rejected();}catch{}
            if(!(e instanceof MemoryError))throw new MemoryError('QUERY_CACHE_DISK_CAPACITY');
        }
        throw e;
    }
    finally {
        const closed=performance.now();state?.close();
        if(profileTrace&&traceResponse?.diagnostics){
            profileTrace.add('state_close',performance.now()-closed);profileTrace.times.total=performance.now()-start;
            if(Buffer.byteLength(JSON.stringify(traceResponse))>traceBudget){delete (d as any).stages_ms;delete (d as any).state_lock;delete (d as any).memory;}
            measureDiagnosticsBytes(traceResponse,d);
        }
    }
}
