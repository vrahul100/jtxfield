import { ACTION_VERB_HEAD_RE, splitCompoundObjectives } from '../siteGoals.js';
import { classifyForemanMessage } from './classify.js';
import { parseGoalCommand } from './goals.js';
import type { ForemanQAToolCall } from './qa.js';

type Action =
    | { kind: 'save'; title: string; site: string; weekly: boolean }
    | { kind: 'status'; query: string; status: 'completed' | 'cancelled' | 'open' }
    | { kind: 'direct' | 'broadcast'; target: string; body: string }
    | { kind: 'labor'; text: string }
    | { kind: 'refuse' | 'clarify' | 'invalid' | 'oversized' };
export type PlannedAction = Action & { id: number; clause: number; span: string };
export type TellPlan = { actions: PlannedAction[]; omitted: number };

const labor = /^(?:i (?:did|worked|logged|spent)|(?:yo )?(?:trabaj[eé]|hice))\b/i;
const edit = /^(?:please )?(?:change|update|set|correct|edit|cambia|pon|corrige|put|log|actualiza)\b.*\b(?:hours?|hrs?|horas?)\b/i;
const weekly = /\b(?:this week|esta semana|by friday|viernes)\b/i;
const time = /\b(?:today|hoy|this week|esta semana|by friday|viernes)\b/gi;
const commandHeads = [
    /tell|ask|text|message|notify|remind|ping|check\s+(?:with|on)|follow\s+up\s+with|reach\s+out\s+to|dile|diles|av[ií]sa(?:le|les)?|preg[uú]ntale|revisa\s+con|checa\s+con|habla\s+con/,
    /let [^,;.!?]{1,36}? know|goal done|cancel goal|reopen goal|meta cumplida|cancelar meta|reabrir meta/,
    /(?:change|correct|edit|cambia|corrige|set|update|put|log|pon|actualiza)(?= [^,;]{1,40}\b(?:hours?|hrs?|horas?)\b)/,
    /i (?:did|worked|spent|logged)|(?:yo )?(?:trabaj[eé]|hice)/,
    /(?:at|en) [^,;.!?]{1,38}, (?:get|finish|fix|install|repair|clean|termina|arregla)/,
    /@\w+/,
].map(pattern => pattern.source).join('|');
const separator = /(?:^|[\s,;.!?]+)(?:(?:and then|and|then|also|y|luego|también)\s+)?/;
const command = new RegExp(separator.source + '(?=(?:please\\s+)?(?:' + commandHeads + ')\\s+)', 'gi');

// Quoted words are message content. A bare conjunction never starts a new command.
export function splitInstructions(text: string): string[] {
    const masked = text.replace(/"[^"]*"|“[^”]*”/g, s => '_'.repeat(s.length));
    const parts: string[] = [];
    let start = 0;
    for (const match of masked.matchAll(command)) {
        const end = match.index;
        const before = text.slice(start, end).trim();
        if (/\b(?:to|que|that|please|not|don't|never)\s*$/i.test(before) && !/^please$/i.test(before)) continue;
        if (before && !/^(?:please|por favor|can you|could you)$/i.test(before)) parts.push(before);
        start = end + match[0].length;
    }
    const tail = text.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
}

function goals(objective: string, isWeekly: boolean, assignment = false): Action[] {
    const clean = objective.replace(time, '').replace(/[.,!\s]+$/, '').trim();
    const prefix = clean.match(/^(?:(?:goal|site ask|meta) (?:for|at|en|para)|at|on|en)\s+([^,:]+)[,:]\s*(.+)$/i);
    const suffix = clean.match(/^(.+)\s+(?:at|on|en|in)\s+([^,;]+)$/i);
    const site = (prefix?.[1] ?? suffix?.[2] ?? '').trim();
    const task = (prefix?.[2] ?? suffix?.[1] ?? clean).trim();
    if (assignment && (!site || !ACTION_VERB_HEAD_RE.test(task) || /[?#]|\bticket\b/i.test(task))) return [];
    return splitCompoundObjectives(task).map(title => ({ kind: 'save', title, site, weekly: isWeekly }));
}

function parseClause(span: string): Action[] {
    if (edit.test(span)) return [{ kind: 'refuse' }];
    if (labor.test(span)) {
        if (/[?#]/.test(span) || (span.match(/\d+(?:[.,]\d+)?\s*(?:h|hours?|hrs?|horas?)\b/gi)?.length ?? 0) > 1)
            return [{ kind: 'clarify' }];
        return [{ kind: 'labor', text: span }];
    }
    const intent = classifyForemanMessage(span, false);
    if (intent.kind === 'ask_worker' || intent.kind === 'collect_project_status') {
        // Existing single-intent matchers shorten text to 500 characters.
        // Never send an unintentionally truncated or ambiguously addressed line.
        if ((intent.question?.length ?? 0) >= 500) return [{ kind: 'oversized' }];
        if (/\b(?:and|y|then|luego)\s+@?[\p{L}.'-]+\s+(?:to|que|should|needs? to)\b/iu.test(span)
            || /(?:\b(?:and|y|then|luego)|,)\s+\p{L}+\s+(?:finish|fix|install|repair|arregla|termina)\b/iu.test(span)
            || /\b(?:and|y)\s+\d+\s*(?:hours?|h|horas?)\b/i.test(span)
            || (span.match(/["“”]/g)?.length ?? 0) % 2 !== 0) return [{ kind: 'clarify' }];
        if (intent.kind === 'collect_project_status') {
            return [{ kind: 'broadcast', target: intent.projectName, body: intent.question || 'How is progress going?' }];
        }
        const assignment = /^(?:please )?(?:tell|have|dile|@|ask\s+\S+\s+to\s)/i.test(span);
        const saves = assignment ? goals(intent.question.replace(/^to\s+/i, ''), weekly.test(span), true) : [];
        return [...saves, { kind: 'direct', target: intent.workerName, body: intent.question }];
    }
    const goal = parseGoalCommand(span);
    if (goal?.kind === 'plan') return goals(goal.objective, goal.weekly || weekly.test(span));
    if (goal && goal.kind !== 'view') {
        const status = goal.kind === 'reopen' ? 'open' : goal.kind.startsWith('cancel') ? 'cancelled' : 'completed';
        return [{ kind: 'status', status, query: 'id' in goal ? goal.id : goal.query }];
    }
    return [{ kind: 'clarify' }];
}

function admit(clauses: { span: string; items: Action[] }[]): TellPlan {
    const actions: PlannedAction[] = [];
    const multipleLogs = clauses.filter(c => c.items.some(a => a.kind === 'labor')).length > 1;
    for (const [clause, { span, items }] of clauses.entries()) {
        if (actions.length + items.length > 8) return { actions, omitted: clauses.length - clause };
        for (const item of items) {
            const action: Action = multipleLogs && item.kind === 'labor' ? { kind: 'clarify' } : item;
            actions.push({ ...action, id: actions.length, clause, span });
        }
    }
    return { actions, omitted: 0 };
}

export function planInstructions(text: string): TellPlan | null {
    const spans = splitInstructions(text.trim());
    if (spans.length === 1 && /^(?:ask|tell|text|dile|avisa)\b/i.test(text) &&
        /\b(?:don't|do not|never|no le|no les|nunca)\s+(?:tell|ask|dile|avisa|text)\b/i.test(text)) {
        return admit([{ span: text, items: [{ kind: 'clarify' }] }]);
    }
    const clauses = spans.map(span => ({ span, items: parseClause(span) }));
    // A mention inside a question, quotation or negation is not a dispatch.
    if (clauses.length > 1 && clauses[0].items[0]?.kind === 'clarify'
        && !/^(?:tell|ask|dile|let|@|avisa|text|message|notify)\b/i.test(clauses[0].span)) return null;
    const items = clauses.flatMap(c => c.items);
    if (items.length === 0) return null;
    const primary = classifyForemanMessage(text, false);
    const isRelay = primary.kind === 'ask_worker' || primary.kind === 'collect_project_status';
    const dispatch = items.some(a => ['direct', 'broadcast', 'save', 'status'].includes(a.kind));
    if (!isRelay && !dispatch) return null;
    // Ordinary requests keep their authoritative single-purpose handlers.
    if (spans.length === 1 && items.length === 1) {
        const only = items[0];
        if (only.kind === 'direct' || only.kind === 'broadcast' || (only.kind === 'save' && !only.site)) return null;
    }
    return admit(clauses);
}

// The model proposes actions, never recipients or labor absent from the source.
export function planTools(text: string, calls: ForemanQAToolCall[]): TellPlan {
    const spans = splitInstructions(text);
    const selfReports = spans.filter(s => labor.test(s));
    const negated = /\b(?:don't|do not|never|no le|no les|nunca)\s+(?:tell|ask|dile|avisa|text)\b/i.test(text);
    const clauses: { span: string; items: Action[] }[] = spans.map(span => ({ span, items: [] }));
    const seen = new Set<string>();
    const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, ' ').trim();
    const contains = (s: string, value: string) => !!norm(value) && (' ' + norm(s) + ' ').includes(' ' + norm(value) + ' ');
    const rejected: Action[] = [];
    for (const call of calls) {
        const arg = (key: string) => typeof call.arguments?.[key] === 'string' ? String(call.arguments[key]).trim() : '';
        const direct = call.name === 'relay_to_worker';
        const target = arg(direct ? 'worker_name' : 'project_name');
        const body = arg('question');
        const objective = arg('objective');
        const query = arg('goal_query');
        const status = arg('status');
        let matched = false;
        for (const clause of clauses) {
            const { span } = clause;
            let items: Action[] = [];
            if (negated || /\b(?:don't|do not|never|no le|no les|nunca)\b/i.test(span)) continue;
            if (call.name === 'handoff_to_work_log' && labor.test(span)) {
                items = selfReports.length === 1 ? parseClause(span) : [{ kind: 'clarify' }];
            } else if ((direct || call.name === 'relay_to_project_crew') && body && body.length <= 500
                && (contains(span, target) || (!direct && target === 'all' && /\b(?:team|everyone|todos|equipo)\b/i.test(span)))) {
                const parsed = parseClause(span);
                const relay = parsed.find(a => a.kind === 'direct' || a.kind === 'broadcast');
                // When deterministic parsing already claimed this clause, require exact target and grounded body
                // so a multi-worker note can never cross-send one worker's task to another.
                if (relay && (relay.kind !== (direct ? 'direct' : 'broadcast') || norm(relay.target) !== norm(target) || !contains(span, body))) continue;
                if (parsed.some(a => a.kind === 'oversized')) continue;
                // When deterministic parsing did NOT match this phrasing, accept any natural EN/ES/Spanglish wording
                // (including paraphrased bodies) as long as the recipient is grounded in this clause.
                items = [{ kind: direct ? 'direct' : 'broadcast', target, body }];
            } else if (call.name === 'create_goal' && contains(span, objective)
                && !labor.test(span) && /\b(?:goal|plan|track|meta|make sure|finish|fix|install|complete|repair|termina|arregla)\b/i.test(span) && !/[?]|\b(?:if|whether)\b/i.test(span)
                && ['today', 'this_week', ''].includes(arg('timeframe')) && (arg('timeframe') !== 'this_week' || weekly.test(span))) {
                const assignments = parseClause(span).filter(a => a.kind === 'save');
                items = assignments.length ? assignments : goals(objective, weekly.test(span));
            } else if (call.name === 'update_goal_status' && contains(span, query)
                && (status === 'open' || status === 'completed' || status === 'cancelled')) {
                const expected = status === 'open' ? /reopen|reabrir/i : status === 'completed' ? /done|complet|cumplida/i : /cancel|drop/i;
                if (expected.test(span) && /\b(?:goal|ask|meta|mark|cancel|reopen|reabrir)\b/i.test(span)
                    && !/[?]|\b(?:if|whether|si)\b/i.test(span)) items = [{ kind: 'status', query, status }];
            }
            if (!items.length) continue;
            if (edit.test(span)) items = [{ kind: 'refuse' }];
            for (const item of items) {
                const key = JSON.stringify(item).toLowerCase();
                if (!seen.has(key)) clause.items.push(item);
                seen.add(key);
            }
            matched = true;
            break;
        }
        if (!matched && !rejected.length) rejected.push({ kind: 'invalid' });
    }
    if (rejected.length) clauses.push({ span: '', items: rejected });
    return admit(clauses.filter(c => c.items.length));
}
