export type ForemanIntent =
    | { kind: 'crew_status'; projectName?: string }
    | { kind: 'collect_project_status'; projectName: string; question?: string }
    | { kind: 'end_of_day' }
    | { kind: 'help' }
    | { kind: 'greeting' }
    | { kind: 'ask_worker'; workerName: string; question: string }
    | { kind: 'refuse_payroll_edit' }
    | { kind: 'fall_through' };

const RESERVED_COLON_PREFIXES = new Set([
    'today',
    'week',
    'weekly',
    'plan',
    'goal',
    'goals',
    'status',
    'note',
    'update',
    'hoy',
    'semana',
    'meta',
    'metas',
]);

const NON_WORKER_NAMES = new Set([
    'me', 'us', 'the', 'a', 'an', 'my', 'our', 'all', 'any', 'some', 'someone', 'everyone',
    'status', 'update', 'progress', 'report', 'summary', 'hours', 'time', 'ticket', 'tickets',
    'project', 'projects', 'crew', 'team', 'work', 'job', 'site', 'goal', 'goals',
    'for', 'about', 'on', 'to', 'at', 'in', 'of', 'from', 'with', 'if', 'whether',
    'what', 'who', 'where', 'when', 'why', 'how', 'which',
    'estado', 'resumen', 'horas', 'avance', 'equipo', 'cuadrilla', 'proyecto',
    'por', 'sobre', 'de', 'el', 'la', 'los', 'las', 'un', 'una', 'si', 'que',
]);

function stripLeadingConnector(text: string): string {
    return text.replace(/^(?:to|that|about|que)\s+/i, '').trim() || text.trim();
}

/**
 * High-confidence crew commands only. Photos, direct ticket edits, and the
 * foreman's own labor ("4 hours drywall") fall through to the worker logger.
 */
export function classifyForemanMessage(text: string, hasMedia: boolean): ForemanIntent {
    const raw = text.trim();
    if (hasMedia || !raw) return { kind: 'fall_through' };

    if (/^(?:hi|hey|hello|hola|buenos d[ií]as|buenas tardes|buenas noches|good morning|good afternoon)[!.?\s]*$/i.test(raw)) {
        return { kind: 'greeting' };
    }
    if (/^(?:help|ayuda|what can you do|qu[eé] puedes hacer)[?.!\s]*$/i.test(raw)) {
        return { kind: 'help' };
    }

    // Team-wide broadcast: "let the team know ...", "tell everyone ...", "notify the crew ..."
    const letTeamKnow = raw.match(
        /^(?:please\s+)?let\s+(?:the\s+)?(?:team|crew|everyone|all(?:\s+crew)?)\s+know(?:\s+that)?\s+([\s\S]+)$/i,
    );
    if (letTeamKnow) {
        const msg = letTeamKnow[1].trim();
        if (msg) return { kind: 'collect_project_status', projectName: 'all', question: msg.slice(0, 500) };
    }

    const broadcastTeam = raw.match(
        /^(?:please\s+)?(?:ask|tell|text|message|ping|notify|remind|av[ií]sa(?:le|les)?(?:\s+a)?|diles(?:\s+a)?|m[aá]ndales(?:\s+a)?)\s+(?:the\s+team|the\s+crew|everyone|all\s+crew|la\s+cuadrilla|el\s+equipo|todos)\s+([\s\S]+)$/i,
    );
    if (broadcastTeam) {
        const msg = stripLeadingConnector(broadcastTeam[1]);
        if (msg) return { kind: 'collect_project_status', projectName: 'all', question: msg.slice(0, 500) };
    }

    // Project-level collection/notice: "ask the Downtown crew for an update", "let the Westside crew know ..."
    const letProjectKnow = raw.match(
        /^(?:please\s+)?let\s+(?:the\s+)?([A-Za-z0-9À-ÿ'.-]+(?:\s+[A-Za-z0-9À-ÿ'.-]+)?)\s+crew\s+know(?:\s+that)?\s+([\s\S]+)$/i,
    );
    if (letProjectKnow) {
        const projectName = letProjectKnow[1].trim();
        const msg = letProjectKnow[2].trim();
        if (msg) return { kind: 'collect_project_status', projectName, question: msg.slice(0, 500) };
    }

    const askProjectCrew = raw.match(
        /^(?:please\s+)?(?:ask|check with|ping|text|tell|message|notify|remind)\s+(?:the\s+)?([A-Za-z0-9À-ÿ'.-]+(?:\s+[A-Za-z0-9À-ÿ'.-]+)?)\s+crew(?:\s+(?:for|about|to|on|that)\s+([\s\S]+)|\s+([\s\S]+))?$/i,
    );
    if (askProjectCrew) {
        const projectName = askProjectCrew[1].trim();
        const rawQ = askProjectCrew[2] || askProjectCrew[3] || 'for a status update';
        return { kind: 'collect_project_status', projectName, question: rawQ.trim().slice(0, 500) };
    }

    const collectProject = raw.match(
        /^(?:collect|gather)\s+status\s+(?:from|on|for)\s+(?:the\s+)?([A-Za-z0-9À-ÿ'.-]+(?:\s+[A-Za-z0-9À-ÿ'.-]+)?)(?:\s+crew)?[.!?]*$/i,
    );
    if (collectProject) {
        return { kind: 'collect_project_status', projectName: collectProject[1].trim(), question: 'for a status update' };
    }

    // Individual worker notice/query:
    // - "let Carlos know ..."
    // - "@rv add more details to #12" or "rv: add more details to #12"
    // - "ask Carlos if the trench was included" / "tell rv to update #12 & add more details"
    const letWorkerKnow = raw.match(
        /^(?:please\s+)?let\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'.-]{0,40})\s+know(?:\s+that)?\s+([\s\S]+)$/i,
    );
    if (letWorkerKnow && !NON_WORKER_NAMES.has(letWorkerKnow[1].toLowerCase())) {
        const msg = letWorkerKnow[2].trim();
        if (msg) return { kind: 'ask_worker', workerName: letWorkerKnow[1], question: msg.slice(0, 500) };
    }

    const directMention = raw.match(
        /^(?:@([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'.-]{0,40})|([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'.-]{0,40}):)\s+([\s\S]+)$/,
    );
    if (directMention) {
        const candidate = (directMention[1] || directMention[2] || '').trim();
        const msg = directMention[3].trim();
        if (candidate && msg && !RESERVED_COLON_PREFIXES.has(candidate.toLowerCase())) {
            return { kind: 'ask_worker', workerName: candidate, question: msg.slice(0, 500) };
        }
    }

    const ask = raw.match(
        /^(?:please\s+)?(ask|text|tell|message|ping|remind|notify|have|check\s+(?:with|on)|follow\s+up\s+with|reach\s+out\s+to|pregunta(?:le)?(?:\s+a)?|dile(?:\s+a)?|m[aá]ndale(?:\s+a)?|escr[ií]bele(?:\s+a)?|av[ií]sale(?:\s+a)?|recu[eé]rdale(?:\s+a)?|revisa\s+con|checa\s+con|habla\s+con)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'.-]{0,40})\s+([\s\S]+)$/i,
    );
    if (ask) {
        const verb = ask[1].toLowerCase();
        const workerName = ask[2];
        if (!NON_WORKER_NAMES.has(workerName.toLowerCase())) {
            const rawQuestion = ask[3].trim();
            const shouldStripConnector = /^(?:tell|remind|notify|have|check\s+(?:with|on)|follow\s+up\s+with|reach\s+out\s+to|dile|av[ií]sale|recu[eé]rdale|revisa\s+con|checa\s+con|habla\s+con)/.test(verb);
            const question = shouldStripConnector ? stripLeadingConnector(rawQuestion) : rawQuestion;
            if (question) return { kind: 'ask_worker', workerName, question: question.slice(0, 500) };
        }
    }

    if (/#\d+\b|\bticket\s*#?\s*\d+/i.test(raw)) return { kind: 'fall_through' };
    if (looksLikeOwnWorkLog(raw)) return { kind: 'fall_through' };

    if (/\b(?:change|set|update|correct|cambia|pon)\b/i.test(raw) && /\b(?:hours|horas|hrs|hr)\b/i.test(raw)) {
        return { kind: 'refuse_payroll_edit' };
    }

    if (/^(?:wrap up|end of day|eod|cierre|close (?:the )?day|how(?:'d| did) we do)\b/i.test(raw)) {
        return { kind: 'end_of_day' };
    }

    // Project-specific crew status: "status on Downtown", "how's Downtown", "who's on Westside"
    const projectStatus = raw.match(
        /^(?:status|crew|how(?:'s| is)(?: the crew on)?|who(?:'s| is) on)\s+(?:on\s+|at\s+|for\s+)?(?:the\s+)?([A-Za-z0-9À-ÿ'.-]+(?:\s+[A-Za-z0-9À-ÿ'.-]+)?)(?:\s+project|\s+job)?[.!?]*$/i,
    );
    if (projectStatus) {
        const candidate = projectStatus[1].trim();
        if (!/^(?:the crew|everyone|status|today|hours)$/i.test(candidate)) {
            return { kind: 'crew_status', projectName: candidate };
        }
    }

    if (
        /^(?:crew|status|resumen)\b/i.test(raw)
        || /\b(?:who(?:'s| is| has)?(?:\s+\w+){0,4}\s+missing|missing hours|qui[eé]n falta|how(?:'s| is) the crew|where is everyone|how many hours|cu[aá]ntas horas|what did (?:we|the crew) log)\b/i.test(raw)
    ) {
        return { kind: 'crew_status' };
    }

    return { kind: 'fall_through' };
}

function looksLikeOwnWorkLog(text: string): boolean {
    const hasHours = /\d+(?:[.,]\d+)?\s*(?:h|hr|hrs|hour|hours|horas)\b/i.test(text);
    const asking = /\?|\b(?:who|missing|qui[eé]n|ask|pregunta|text|tell)\b/i.test(text);
    return hasHours && !asking;
}

export function isForemanMember(member: { member_kind?: string | null }): boolean {
    return member.member_kind === 'foreman';
}
