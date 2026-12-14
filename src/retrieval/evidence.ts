import { hasTerm, identifiers, terms } from './lexical.js';
// Query scaffolding is not subject evidence. Broad uses its existing lexical channel.
const scaffolding = new Set(terms('上次 最终 采用 修复 复核 办法 之前 过去 为什么 修改 处理 当前 正式 环境 记录 方案 解决 当时 执行 实施 建议 提案 否决 实际 查找 查 找 怎样 应 当 已经 什么 哪些 能够 验证 结果 原因 什么办法 adopted implemented proposed rejected solution previously final fix review a an the and or but of to for from in on at by with as is are was were be been being have has had do does did this that these those it its i we you they their our my your which what how why when where who should would could can must may will not no if then than also into about through during before after including exactly explicitly said made current previous user'));
export const focusTerms = (query: string) => terms(query).filter(t => !scaffolding.has(t));
export type FactState = 'implemented'|'proposed'|'rejected'|'disputed'|'superseded'|'unknown';
export function answerIntent(query: string) {
    if (/否决|拒绝|放弃|rejected|ruled out/i.test(query)) return 'rejected';
    if (/建议|提案|可选|propos|suggest/i.test(query)) return 'proposed';
    if (/采用|实施|执行|最终|上次.*解决|implemented|adopted|actually|ultimately/i.test(query)) return 'implemented';
    return 'unknown';
}
// These are explicit local claims, not factual verification. Ambiguous/mixed language stays unknown.
export function factState(text: string, basis: string, disputed = false): FactState {
    if (disputed) return 'disputed';
    if (basis === 'model_inference') return 'unknown';
    const rejected = /(?:讨论后|明确|已经|已|最终)?(?:否决|拒绝采用|放弃该方案)|\b(?:rejected|ruled out)\b/i.test(text);
    const proposed = /未实施|尚未(?:执行|实施)|仅(?:为|是)?建议|建议(?:尝试|采用)|\b(?:proposed|suggested)\b/i.test(text);
    // Require an affirmative, attributed execution statement, not the word "implemented" alone.
    const implemented = /(?:我们|团队|用户|维护者|实际|最终|当时)(?:已经|已|最终)?(?:采用了|实施了|部署了|执行了)|\b(?:we|the team|maintainers) (?:actually |finally |have )?(?:implemented|adopted|deployed)\b/i.test(text);
    const superseded = /(?:已被|已经被).{1,60}(?:替代|取代)|\bwas superseded by\b/i.test(text);
    if (Number(rejected)+Number(implemented)+Number(superseded)>1) return 'unknown';
    if (superseded) return 'superseded';
    if (rejected) return 'rejected';
    if (implemented && !/未采用|没有采用|not adopted|not implemented/i.test(text)) return 'implemented';
    if (proposed) return 'proposed';
    return 'unknown';
}
// Han prose may touch an ASCII reference; identifier extensions still cannot match.
function referencePattern(id:string,pathSuffix=false) {
    const value=pathSuffix?id.replace(/^\//,''):id;
    const left='(^|[^\\p{L}\\p{N}_./@-]'+(/^\p{Script=Han}/u.test(value)?'':'|\\p{Script=Han}')+(pathSuffix&&id.includes('/')?'|/':'')+')';
    const right='(?=$|[^\\p{L}\\p{N}_./@-]'+(/\p{Script=Han}$/u.test(value)?'':'|\\p{Script=Han}')+'|\\.(?=\\s|$))';
    return new RegExp(left+value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+right,'iu');
}
function matchPatternAt(text:string,re:RegExp) {
    const m=re.exec(text);
    return m?m.index+m[1].length:-1;
}
const namedReferences=(query:string)=>[...new Set([...identifiers(query),...(query.match(/[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)+|\b[A-Z]{2,}\d*\b|\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/gu)??[]).map(x=>x.toLowerCase())])];
const isAscii = (s: string) => /^[\x00-\x7f]+$/.test(s);
// References constrain what a hit can support, not what the semantic channel may find.
// Calendar dates are context; numeric error codes and named code/path references remain evidence.
export function referenceEvidence(query:string) {
    const refs=namedReferences(query)
        .filter(x=>!/^20\d{2}(?:\d{4}|[-_]\d{1,2}[-_]\d{1,2})?$/.test(x));
    const referenceTerms=new Set(refs.flatMap(terms)),subject=focusTerms(query).filter(t=>!referenceTerms.has(t));
    const patterns=refs.map(id=>{
        if(/^\d+\.\d+(?:\.0)+$/.test(id)) {
            const rawLine=id.replace(/(?:\.0)+$/,'');
            const line=rawLine.replace(/\./g,'\\.');
            return {
                re:new RegExp(`(^|[^\\p{L}\\p{N}_./@-]|\\p{Script=Han})v?${line}(?:\\.0)*(?=$|[^\\p{L}\\p{N}_./@-]|\\p{Script=Han}|\\.(?=\\s|$))`,'iu'),
                needle:rawLine.toLowerCase()
            };
        }
        return {
            re:referencePattern(id,true),
            needle:isAscii(id)?id.replace(/^\//,'').toLowerCase():undefined
        };
    });
    return (text:string,words=new Set(terms(text)))=>{
        const lower=refs.length?text.toLowerCase():'';
        const coverage=refs.length?patterns.filter(p=>(p.needle===undefined||lower.includes(p.needle))&&p.re.test(text)).length/refs.length:1;
        // Match Han compounds inside a single segmented word (never across word boundaries).
        let subjectCoverage=0;
        if(subject.length) {
            let hits=0;
            for(const t of subject) if(hasTerm(words,t)) hits++;
            subjectCoverage=hits/subject.length;
        }
        return {count:refs.length,coverage,subjectCount:subject.length,subjectCoverage};
    };
}
export type SupportLevel = 'direct'|'partial'|'missing';
export type SupportEntity = { anyOf: string[]; kind: 'path'|'code'|'name'|'term'|'number' };
export type SupportQualifier = { anyOf: string[]; kind: 'location'|'platform'|'edition'|'time'|'tier' };
export type SupportAnswerKind = 'location'|'quantity'|'time'|'boolean'|'choice'|'unknown';
export type SupportRequirement = { entities: SupportEntity[]; relations: { test: RegExp; label: string }[]; qualifiers: SupportQualifier[]; answer: SupportAnswerKind; subject: string[] };
export type SupportAssessment = { level: SupportLevel; basis: string[]; subject_coverage: number; entities_covered: number; entities_required: number; relation_covered: boolean; qualifiers_covered: number; qualifiers_required: number; answer_covered: boolean };
export type SupportSignal = { exact: number; coverage: number; cosine: number; threshold: number; referenceBackground?: boolean; subjectCoverage: number };
const englishScaffolding=new Set('the a an and or but of to for from in on at by with as is are was were be been being have has had do does did this that these those it its i we you they their our my your which what how why when where who should would could can must may will not no if then than also into about through during before after including exactly explicitly said made current previous user use using check find fix'.split(' '));
const relationRules=[
    {test:/共享|共用|同一(?:个)?|相同|一致|符号链接|软链接|硬链接|互指|链接到|指向|symlink|shared?|same(?: folder| directory)?|identical|link(?:ed)? to/i,label:'share_or_link'},
    {test:/区别|差异|不同|对比|比较|versus|\bvs\b|differ/i,label:'compare'},
    {test:/冲突|矛盾|不一致|contradict|conflict/i,label:'conflict'},
    {test:/依赖|取决于|depends? on/i,label:'depend'},
    {test:/替换|取代|迁移|改为|supersed|replac|migrat/i,label:'supersede'}
];
const normalizeEntity=(value:string)=>value.trim().replace(/^[`'"「『]+|[`'"」』]+$/g,'').toLowerCase();
// Confirmed aliases only. Unknown wording stays literal so a near miss cannot
// inherit a direct label from a synonym guess.
const qualifierSynonyms:Record<string,string[]>={
    '网页版':['网页版','web','browser','网页'],
    '桌面版':['桌面版','desktop','客户端'],
    '手机版':['手机版','mobile','手机'],
    '移动版':['移动版','mobile','移动端'],
    '团队版':['团队版','team','团队计划','团队套餐'],
    '个人版':['个人版','personal','个人计划','个人套餐'],
    '企业版':['企业版','enterprise','企业计划','企业套餐'],
    '专业版':['专业版','pro','professional'],
    '免费版':['免费版','free'],
    '付费版':['付费版','paid','premium'],
    '旗舰版':['旗舰版','flagship','ultimate'],
    '标准版':['标准版','standard'],
    '基础版':['基础版','basic','starter'],
    '高级版':['高级版','advanced','premium'],
    '初版':['初版','第一版','first edition','1st edition'],
    '重印版':['重印版','再版','reprint','reprint edition'],
    '修订版':['修订版','revised edition','revision'],
    '团队订阅':['团队订阅','team','团队计划','团队套餐'],
    '个人订阅':['个人订阅','personal','个人计划','个人套餐'],
    '企业订阅':['企业订阅','enterprise','企业计划','企业套餐'],
    '家庭订阅':['家庭订阅','family','家庭计划','家庭套餐'],
    '周二':['周二','星期二','tuesday','tue'],
    '周四':['周四','星期四','thursday','thu'],
    '周一':['周一','星期一','monday','mon'],
    '周三':['周三','星期三','wednesday','wed'],
    '周五':['周五','星期五','friday','fri'],
    '周六':['周六','星期六','saturday','sat'],
    '周日':['周日','周天','星期日','星期天','sunday','sun']
};
const answerKind=(query:string):SupportAnswerKind=>{
    if(/哪里|哪儿|何处|位置|路径|目录|文件夹|保存在|存放在|位于|存放于|产物|输出到|\bwhere\b|\bpath\b|\bdirectory\b|\bfolder\b|\blocation\b|\bsaved\b|\bstored\b/i.test(query))return 'location';
    if(/多少|几次|多久|多大|几天|几小时|几个月|几年|限制|上限|尺寸|\bhow many\b|\bhow much\b|\blimit\b|\bsize\b/i.test(query))return 'quantity';
    if(/什么时候|哪天|周几|几号|日期|时间|\bwhen\b|\bwhat time\b|\bdate\b/i.test(query))return 'time';
    if(/是否|是不是|有没有|能否|可以吗|\bwhether\b|\bis there\b|\bdoes\b/i.test(query))return 'boolean';
    if(/哪种|哪个|哪一|什么格式|什么纸|哪间|哪版|哪仓|哪个平台|\bwhich\b|\bwhat format\b/i.test(query))return 'choice';
    return 'unknown';
};
const answerSatisfied=(kind:SupportAnswerKind,text:string)=>{
    if(kind==='unknown'||kind==='choice')return true;
    if(kind==='location')return /(?:^|[\s(（])(?:~|\.{0,2}\/|\/)[^\s，。；、）)]+|[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:md|txt|json|srt|vtt|ass|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|zip|html?|csv|mp4|mov|wav|mp3)\b|位置|路径|目录|文件夹|保存在|存放在|位于|存放于|\bpath\b|\bdirectory\b|\bfolder\b|\blocation\b|\bsaved\b|\bstored\b/i.test(text);
    if(kind==='quantity')return /\d+(?:\.\d+)?\s*(?:天|次|小时|分钟|秒|个月|年|页|克|公斤|千克|厘米|毫米|米|元|块|份|个|间|台|人|本|张|条|字|%|MB|GB|KB|TB)|\d+(?:\.\d+)?\s*(?:days?|times?|hours?|minutes?|months?|years?|pages?|grams?|kg|cm|mm|meters?|MB|GB|KB|TB)|[一二三四五六七八九十百千万两]+(?:次|天|小时|分钟|秒|个月|年|页|克|公斤|厘米|毫米|米|元|块|份|个|间|台|人|本|张|条|字)/i.test(text);
    if(kind==='time')return /\d{1,2}月\d{1,2}日|\d{4}[-/]\d{1,2}[-/]\d{1,2}|(?:周|星期)[一二三四五六日天]|今天|昨天|明天|上午|下午|晚上|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(?:today|yesterday|tomorrow)\b/i.test(text);
    return /是|否|可以|不能|支持|不支持|有|没有|需要|不需要|共享|相同|一致|符号链接|指向|属于|\byes\b|\bno\b|\bcan\b|\bcannot\b|\bsupported?\b|\bunsupported?\b|\bsame\b|\bshared?\b/i.test(text);
};
// Entity and relation requirements are answerability checks, not recall filters.
// A person number or a shared public path remains a useful clue but cannot alone
// establish that the returned record answers the requested subject or relation.
export function supportRequirements(query:string):SupportRequirement {
    const entities=new Map<string,SupportEntity>(),add=(values:string[],kind:SupportEntity['kind'])=>{
        const anyOf=[...new Set(values.map(normalizeEntity).filter(value=>value.length>=2&&!englishScaffolding.has(value)))];
        const key=anyOf.join('|');
        if(anyOf.length&&!entities.has(key)) entities.set(key,{anyOf,kind});
    };
    const slashGroups=[...query.matchAll(/(?<![\p{L}\p{N}_/.-])([\p{L}\p{N}_+-]{2,})\s*[/／]\s*([\p{L}\p{N}_+-]{2,})(?![\p{L}\p{N}_/.-])/gu)]
        .map(match=>[match[1],match[2]]);
    const isPath=(id:string)=>id.startsWith('/')||id.startsWith('./')||id.startsWith('../')||id.includes('\\')||
        (id.match(/\//g)??[]).length>1||/\/[^/]*\.[a-z0-9]+$/i.test(id);
    const found=identifiers(query);
    const paths=found.filter(isPath);
    for(const path of paths) add([path],'path');
    const numbers=found.filter(id=>/^\d{4,}$/.test(id)&&!/^20\d{2}(?:\d{4}|[-_]\d{1,2}[-_]\d{1,2})?$/.test(id));
    const slashText=new Set(slashGroups.map(group=>group.join('/').toLowerCase()));
    const codes=found.filter(id=>!paths.includes(id)&&!numbers.includes(id)&&!slashText.has(id)&&
        !/^20\d{2}(?:\d{4}|[-_]\d{1,2}[-_]\d{1,2})?$/.test(id));
    for(const code of codes) add([code],'code');
    const quoted=[...query.matchAll(/[`'"「『]([^`'"」』]{2,80})[`'"」』]/g)].map(match=>match[1]);
    for(const value of quoted) add([value],'code');
    const names=[...query.matchAll(/\b[A-Z][A-Za-z0-9.+#_-]{2,}\b/g)].map(match=>match[0])
        .filter(value=>!englishScaffolding.has(value.toLowerCase())&&!/[_.-]$/.test(value)&&
            !paths.some(path=>path.includes(value.toLowerCase()))&&!codes.some(code=>code.includes(value.toLowerCase())));
    for(const name of names) add([name],'name');
    for(const group of slashGroups) add(group,'term');
    const groups=[...entities.values()];
    const same=(a:SupportEntity,b:SupportEntity)=>a.anyOf.length===b.anyOf.length&&a.anyOf.every(value=>b.anyOf.includes(value));
    const required=groups.filter((entity,index)=>!groups.some((other,otherIndex)=>otherIndex!==index&&
        (same(entity,other)&&otherIndex<index||
        other.anyOf.length>entity.anyOf.length&&entity.anyOf.every(value=>other.anyOf.includes(value)))));
    const qualifiers=new Map<string,SupportQualifier>();
    const addQualifier=(values:string[],kind:SupportQualifier['kind'])=>{
        const anyOf=[...new Set(values.map(normalizeEntity).filter(value=>value.length>=2))];
        const key=anyOf.join('|');
        if(anyOf.length&&!qualifiers.has(key)) qualifiers.set(key,{anyOf,kind});
    };
    for(const match of query.matchAll(/[东南西北中上下前后新老初重第](?:仓|馆|区|店|楼|院|库|房)/gu))
        addQualifier([match[0]],'location');
    for(const match of query.matchAll(/网页版|桌面版|手机版|移动版|团队版|个人版|企业版|专业版|免费版|付费版|旗舰版|标准版|基础版|高级版|初版|重印版|再版|修订版|第[一二三四五六七八九十\d]+版/gu))
        addQualifier(qualifierSynonyms[match[0]]??[match[0]],'platform');
    for(const match of query.matchAll(/(?:周|星期)[一二三四五六日天]/gu))
        addQualifier(qualifierSynonyms[match[0]]??[match[0]],'time');
    for(const match of query.matchAll(/\b(team|personal|enterprise|business|free|paid|pro|premium|basic|standard)\s+(plan|tier|edition|version)\b/gi))
        addQualifier([match[1],match[0]],'tier');
    for(const match of query.matchAll(/(?:团队|个人|企业|家庭)(?:订阅|套餐|计划)/gu))
        addQualifier(qualifierSynonyms[match[0]]??[match[0]],'tier');
    const referenceTerms=new Set(required.flatMap(entity=>entity.anyOf.flatMap(terms)));
    const subject=focusTerms(query).filter(term=>!referenceTerms.has(term));
    return {entities:required.slice(0,8),relations:relationRules.filter(rule=>rule.test.test(query)),
        qualifiers:[...qualifiers.values()],answer:answerKind(query),subject};
}
type CompiledMatcher = { han: true; value: string } | { han: false; re?: RegExp; needle?: string; value: string };
type CompiledSupport = {
    entities: { kind: SupportEntity['kind']; matchers: CompiledMatcher[] }[];
    qualifiers: { kind: SupportQualifier['kind']; matchers: CompiledMatcher[] }[];
};
const compiledSupportCache = new WeakMap<SupportRequirement, CompiledSupport>();
const compileValue = (value: string): CompiledMatcher => {
    if (/\p{Script=Han}/u.test(value)) return { han: true, value };
    const needle = isAscii(value) ? (/[\\/]/.test(value) ? value.replace(/^\//, '') : value).toLowerCase() : undefined;
    try { return { han: false, re: referencePattern(value, /[\\/]/.test(value)), needle, value }; }
    catch { return { han: false, needle, value }; }
};
function compiledRequirements(requirements: SupportRequirement): CompiledSupport {
    let cached = compiledSupportCache.get(requirements);
    if (!cached) {
        cached = {
            entities: requirements.entities.map(entity => ({ kind: entity.kind, matchers: entity.anyOf.map(compileValue) })),
            qualifiers: requirements.qualifiers.map(qualifier => ({ kind: qualifier.kind, matchers: qualifier.anyOf.map(compileValue) }))
        };
        compiledSupportCache.set(requirements, cached);
    }
    return cached;
}
const matchAny = (text: string, lower: string, matchers: CompiledMatcher[]) =>
    matchers.some(m => m.han ? lower.includes(m.value) : (m.re ? ((m.needle === undefined || lower.includes(m.needle)) && m.re.test(text)) : lower.includes(m.value)));
export function supportAssessment(requirements:SupportRequirement,text:string,_words:Set<string>|undefined,signal:SupportSignal):SupportAssessment {
    const compiled=compiledRequirements(requirements);
    // Single pass over compiled requirements; the lowercased copy is only
    // materialized when an entity or qualifier actually needs it.
    const needLower=compiled.entities.length>0||compiled.qualifiers.length>0;
    const lower=needLower?text.toLowerCase():'';
    const entitiesRequired=compiled.entities.length;
    let entitiesCovered=0;
    const missingKinds:SupportEntity['kind'][]=[];
    for(const entity of compiled.entities) {
        if(matchAny(text,lower,entity.matchers)) entitiesCovered++;
        else missingKinds.push(entity.kind);
    }
    const relationCovered=!requirements.relations.length||requirements.relations.some(rule=>rule.test.test(text));
    const qualifiersRequired=compiled.qualifiers.length;
    let qualifiersCovered=0;
    for(const qualifier of compiled.qualifiers)
        if(matchAny(text,lower,qualifier.matchers)) qualifiersCovered++;
    const qualifiersOk=qualifiersCovered===qualifiersRequired;
    const answerCovered=answerSatisfied(requirements.answer,text);
    const basis:string[]=[];
    const lexical=signal.coverage>=.6, semantic=signal.cosine>=signal.threshold, identifier=signal.exact>0;
    const strongSubject=signal.subjectCoverage>=.6;
    // A missing code symbol does not erase a locally supported subject. Missing
    // product names, vendors or paths do, unless the subject itself is fully covered.
    const entitiesOk=entitiesCovered===entitiesRequired
        || strongSubject&&missingKinds.every(kind=>kind==='code'||kind==='number');
    const result=(level:SupportLevel,extra:string[]=[]):SupportAssessment=>({level,basis:[...basis,...extra],subject_coverage:signal.subjectCoverage,
        entities_covered:entitiesCovered,entities_required:entitiesRequired,relation_covered:relationCovered,
        qualifiers_covered:qualifiersCovered,qualifiers_required:qualifiersRequired,answer_covered:answerCovered});
    if(signal.referenceBackground) {
        basis.push('background_only');
        return result(identifier||lexical||semantic?'partial':'missing');
    }
    if(!identifier&&!lexical&&!semantic) {
        basis.push('no_support_signal');
        return result('missing');
    }
    if(!entitiesOk) basis.push('missing_entity');
    else if(entitiesRequired&&entitiesCovered<entitiesRequired) basis.push('code_symbol_optional');
    if(!relationCovered) basis.push('missing_relation');
    if(!qualifiersOk) basis.push('missing_qualifier');
    if(!answerCovered) basis.push('missing_answer');
    const identifierSupport=identifier&&(strongSubject||!requirements.subject.length);
    const semanticSupport=semantic&&(strongSubject||entitiesRequired>0&&entitiesCovered===entitiesRequired||
        missingKinds.every(kind=>kind==='code'||kind==='number')&&signal.subjectCoverage>=.4);
    if(entitiesOk&&relationCovered&&qualifiersOk&&answerCovered&&(identifierSupport||lexical||semanticSupport)) {
        if(identifierSupport) basis.push('identifier_subject');
        if(lexical) basis.push('lexical_subject');
        if(semanticSupport) basis.push('semantic_subject');
        return result('direct');
    }
    if(!strongSubject) basis.push('weak_subject');
    return result('partial');
}
export type PageSupport = {
    composition: 'multi_record';
    level: 'direct' | 'partial';
    contributors: { id: string; revision: number }[];
    subject_coverage: number;
    entities_covered: number;
    entities_required: number;
    relation_covered: boolean;
    qualifiers_covered?: number;
    qualifiers_required?: number;
    answer_covered?: boolean;
};

/** Compute conservative page-level multi-record joint coverage without upgrading individual weak items. */
export function pageSupportAssessment(
    requirements: SupportRequirement,
    items: any[],
    intent: FactState | 'unknown' = 'unknown',
    tagsById?: Map<string, string[]>,
    subjectById?: Map<string, number>,
    stateById?: Map<string, FactState>
): PageSupport | undefined {
    const itemSubject = (item: any) => item.support?.subject_coverage ?? subjectById?.get(item.id) ?? 0;
    const itemState = (item: any) => item.answer_relevance?.state ?? stateById?.get(item.id) ?? 'unknown';
    const itemTags = (item: any): string[] => item.tags ?? tagsById?.get(item.id) ?? [];
    const itemText = (item: any) => [item.title, item.content].filter(Boolean).join('\n');
    const compiled = compiledRequirements(requirements);
    const multiEntityEligible = (item: any) => {
        if (compiled.entities.length < 3) return false;
        const text = itemText(item), lower = text.toLowerCase();
        return compiled.entities.some(entity => matchAny(text, lower, entity.matchers));
    };
    const rawImportTag = new Set(['codex-memory', 'historical-source', 'raw_memories']);
    const eligible = items.filter(item =>
        (!item.recall_reason?.includes('background_only') || multiEntityEligible(item))
        && !itemTags(item).some(tag => rawImportTag.has(tag))
        && item.applicability === 'current'
        && item.verification?.status !== 'disputed'
        && item.lifecycle !== 'quarantined'
        && item.lifecycle !== 'historical'
        && !item.does_not_imply_current
        && Array.isArray(item.sources) && item.sources.length > 0
        && item.id && Number.isInteger(item.revision)
        && (intent === 'unknown' || (itemState(item) !== 'disputed'
            && (itemState(item) === 'unknown' || itemState(item) === intent)))
        && item.recall_reason?.some((r: string) => ['semantic', 'lexical', 'lexical_weak', 'identifier'].includes(r))
        && itemSubject(item) >= 0.20
    );
    if (eligible.length < 2) return undefined;

    const groups = new Map<string, any[]>();
    for (const item of eligible) {
        const key = `${item.project_id ?? 'global'}|${item.scope}|${item.valid_for?.branch ?? ''}|${item.valid_for?.commit ?? ''}|${item.valid_for?.environment ?? ''}`;
        const list = groups.get(key) ?? [];
        list.push(item);
        groups.set(key, list);
    }

    const compatibleSubjectContext = (chosen: any[], candidate: any) =>
        !chosen.some(s =>
            (s.subject_id && candidate.subject_id && s.subject_id !== candidate.subject_id)
            || (s.context_key && candidate.context_key && s.context_key !== candidate.context_key)
        );

    const evaluateGroup = (subset: any[]) => {
        const combinedText = subset.map(itemText).join('\n'), lower = combinedText.toLowerCase();
        const words = new Set(terms(combinedText));
        const entitiesRequired = compiled.entities.length;
        const entitiesCovered = compiled.entities.filter(entity => matchAny(combinedText, lower, entity.matchers)).length;
        const relationCovered = !requirements.relations.length || requirements.relations.every(rule => rule.test.test(combinedText));
        const qualifiersRequired = compiled.qualifiers.length;
        const qualifiersCovered = compiled.qualifiers.filter(qualifier => matchAny(combinedText, lower, qualifier.matchers)).length;
        const answerCovered = answerSatisfied(requirements.answer, combinedText);
        const subjectCoverage = requirements.subject.length
            ? requirements.subject.filter(t => words.has(t)).length / requirements.subject.length
            : 1;
        const maxItemSubject = Math.max(0, ...subset.map(item => itemSubject(item)));
        const isDirect = entitiesCovered === entitiesRequired
            && relationCovered
            && qualifiersCovered === qualifiersRequired
            && answerCovered
            && maxItemSubject >= 0.50
            && (subjectCoverage >= 0.60 || (entitiesRequired >= 2 && subjectCoverage >= 0.33));
        return { entitiesRequired, entitiesCovered, relationCovered, qualifiersRequired, qualifiersCovered, answerCovered, subjectCoverage, isDirect };
    };

    let bestDirect: PageSupport | undefined;
    for (const group of groups.values()) {
        if (group.length < 2) continue;
        const coveredEntities = new Set<number>();
        const coveredRelations = new Set<number>();
        const coveredQualifiers = new Set<number>();
        const coveredSubject = new Set<string>();
        let answerCovered = requirements.answer === 'unknown' || requirements.answer === 'choice';
        const selected: any[] = [];
        const itemMetrics = group.map(item => {
            const text = itemText(item), lower = text.toLowerCase();
            const words = new Set(terms(text));
            const entHits = compiled.entities.flatMap((entity, idx) => matchAny(text, lower, entity.matchers) ? [idx] : []);
            const relHits = requirements.relations.flatMap((rule, idx) => rule.test.test(text) ? [idx] : []);
            const qualHits = compiled.qualifiers.flatMap((qualifier, idx) => matchAny(text, lower, qualifier.matchers) ? [idx] : []);
            const subjHits = requirements.subject.filter(t => words.has(t));
            const ansHit = !answerCovered && answerSatisfied(requirements.answer, text);
            return { item, entHits, relHits, qualHits, subjHits, ansHit };
        });

        for (const entry of itemMetrics) {
            if (!compatibleSubjectContext(selected, entry.item)) continue;
            const addsNew = selected.length === 0
                || entry.entHits.some(idx => !coveredEntities.has(idx))
                || entry.relHits.some(idx => !coveredRelations.has(idx))
                || entry.qualHits.some(idx => !coveredQualifiers.has(idx))
                || entry.subjHits.some(t => !coveredSubject.has(t))
                || (!answerCovered && entry.ansHit);
            if (!addsNew) continue;
            selected.push(entry.item);
            for (const idx of entry.entHits) coveredEntities.add(idx);
            for (const idx of entry.relHits) coveredRelations.add(idx);
            for (const idx of entry.qualHits) coveredQualifiers.add(idx);
            for (const t of entry.subjHits) coveredSubject.add(t);
            if (entry.ansHit) answerCovered = true;
            if (selected.length >= 2 && evaluateGroup(selected).isDirect) break;
        }
        if (selected.length < 2) continue;
        const evalResult = evaluateGroup(selected);
        if (!evalResult.isDirect) continue;

        const candidate: PageSupport = {
            composition: 'multi_record',
            level: 'direct',
            contributors: selected.map(item => ({ id: item.id, revision: item.revision })),
            subject_coverage: Number(evalResult.subjectCoverage.toFixed(3)),
            entities_covered: evalResult.entitiesCovered,
            entities_required: evalResult.entitiesRequired,
            relation_covered: evalResult.relationCovered,
            ...(evalResult.qualifiersRequired ? { qualifiers_covered: evalResult.qualifiersCovered, qualifiers_required: evalResult.qualifiersRequired } : {}),
            ...(!evalResult.answerCovered ? { answer_covered: false } : {})
        };
        if (!bestDirect || candidate.subject_coverage > bestDirect.subject_coverage)
            bestDirect = candidate;
    }
    return bestDirect;
}

// Whole original sentence/line when possible. Long code lines use contiguous windows.
// Offsets are JS UTF-16 offsets, the same units used by the chunker.
export function evidenceWindow(text: string, query: string, budget = 200) {
    const ids = namedReferences(query), qt = focusTerms(query), lower = text.toLowerCase();
    // ASCII substring needle pre-filter omits only rare Unicode case-folding equivalents such as Latin long s.
    const idPatterns = ids.map(id => ({ id, re: referencePattern(id), needle: isAscii(id) ? id.toLowerCase() : undefined }));
    const units: { start:number; end:number; score:number; match:number|null }[] = [];
    const re = /[^。！？.!?\n]+(?:[。！？.!?]+|\n|$)|[\n。！？.!?]+/g;
    for (const m of text.matchAll(re)) {
        const start=m.index!, end=start+m[0].length, words=new Set(terms(m[0])), unitLower=lower.slice(start,end);
        const exact=idPatterns.filter(p=>(p.needle===undefined||unitLower.includes(p.needle))&&matchPatternAt(m[0],p.re)>=0).map(p=>p.id);
        const matches=qt.filter(t=>words.has(t));
        const positions=[...exact,...matches].map(t=>lower.indexOf(t,start)).filter(p=>p>=start&&p<end);
        units.push({start,end,score:exact.length*8+matches.length,match:positions.length?Math.min(...positions):null});
    }
    // Literal matching across sentence punctuation (e.g. path dots / function names).
    for (const { re: idRe, needle } of idPatterns) {
        if (needle !== undefined && !lower.includes(needle)) continue;
        const at=matchPatternAt(text,idRe); if(at>=0) {
        const start=Math.max(0,text.lastIndexOf('\n',at)+1), next=text.indexOf('\n',at), end=next<0?text.length:next+1;
        units.push({start,end,score:8+qt.filter(t=>text.slice(start,end).toLowerCase().includes(t)).length,match:at});
    } }
    units.sort((a,b)=>b.score-a.score||a.start-b.start);
    const best=units[0]??{start:0,end:text.length,score:0,match:null};
    let start=best.start,end=best.end;
    if(end-start>budget) {
        start=Math.max(best.start,Math.min((best.match??best.start)-Math.floor(budget/4),best.end-budget));end=Math.min(best.end,start+budget);
    } else {
        // Adjacent context may help, but cannot displace the selected evidence.
        const room=budget-(end-start), before=Math.min(start,Math.floor(room/3));start-=before;end=Math.min(text.length,end+room-before);
    }
    if(start>0&&/[\uDC00-\uDFFF]/.test(text[start]))start++;
    if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
    return {start,end,text:text.slice(start,end),selection:best.score>0?'query_window':'chunk_fallback'};
}
