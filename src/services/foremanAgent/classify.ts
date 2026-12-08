export type ForemanIntent =
    | { kind: 'crew_status'; projectName?: string }
    | { kind: 'collect_project_status'; projectName: string; question?: string }
    | { kind: 'end_of_day' }
    | { kind: 'help' }
    | { kind: 'greeting' }
    | { kind: 'ask_worker'; workerName: string; question: string }
    | { kind: 'refuse_payroll_edit' }
    | { kind: 'fall_through' };

/**
 * High-confidence crew commands only. Photos, ticket ids, and the foreman's own
 * labor ("4 hours drywall") fall through to the worker logger.
 */
export function classifyForemanMessage(text: string, hasMedia: boolean): ForemanIntent {
    const raw = text.trim();
    if (hasMedia || !raw) return { kind: 'fall_through' };
    if (/#\d+\b|\bticket\s*#?\s*\d+/i.test(raw)) return { kind: 'fall_through' };
    if (looksLikeOwnWorkLog(raw)) return { kind: 'fall_through' };

    if (/^(?:hi|hey|hello|hola|buenos d[ií]as|buenas tardes|buenas noches|good morning|good afternoon)[!.?\s]*$/i.test(raw)) {
        return { kind: 'greeting' };
    }
    if (/^(?:help|ayuda|what can you do|qu[eé] puedes hacer)[?.!\s]*$/i.test(raw)) {
        return { kind: 'help' };
    }

    // Project-level collection: "ask the Downtown crew for an update" or "check on Downtown crew"
    const askProjectCrew = raw.match(
        /^(?:please\s+)?(?:ask|check with|ping|text)\s+(?:the\s+)?([A-Za-z0-9À-ÿ'.-]+(?:\s+[A-Za-z0-9À-ÿ'.-]+)?)\s+crew(?:\s+(?:for|about|to|on)\s+([\s\S]+)|\s+([\s\S]+))?$/i,
    );
    if (askProjectCrew) {
        const projectName = askProjectCrew[1].trim();
        const rawQ = askProjectCrew[2] || askProjectCrew[3] || 'for a status update';
        return { kind: 'collect_project_status', projectName, question: rawQ.trim() };
    }

    const collectProject = raw.match(
        /^(?:collect|gather)\s+status\s+(?:from|on|for)\s+(?:the\s+)?([A-Za-z0-9À-ÿ'.-]+(?:\s+[A-Za-z0-9À-ÿ'.-]+)?)(?:\s+crew)?$/i,
    );
    if (collectProject) {
        return { kind: 'collect_project_status', projectName: collectProject[1].trim(), question: 'for a status update' };
    }

    // Individual worker query: "ask Carlos if the trench was included"
    const ask = raw.match(
        /^(?:please\s+)?(?:ask|text|tell|message|ping|pregunta(?:le)?(?:\s+a)?|dile(?:\s+a)?|m[aá]ndale(?:\s+a)?|escr[ií]bele(?:\s+a)?)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'.-]{0,40})\s+([\s\S]+)$/i,
    );
    if (ask) {
        const question = ask[2].trim();
        if (question) return { kind: 'ask_worker', workerName: ask[1], question: question.slice(0, 500) };
    }

    if (/\b(?:change|set|update|correct|cambia|pon)\b/i.test(raw) && /\b(?:hours|horas|hrs|hr)\b/i.test(raw)) {
        return { kind: 'refuse_payroll_edit' };
    }

    if (/^(?:wrap up|end of day|eod|cierre|close (?:the )?day|how(?:'d| did) we do)\b/i.test(raw)) {
        return { kind: 'end_of_day' };
    }

    // Project-specific crew status: "status on Downtown", "how's Downtown", "who's on Westside"
    const projectStatus = raw.match(
        /^(?:status|crew|how(?:'s| is)(?: the crew on)?|who(?:'s| is) on)\s+(?:on\s+|at\s+|for\s+)?(?:the\s+)?([A-Za-z0-9À-ÿ'.-]+(?:\s+[A-Za-z0-9À-ÿ'.-]+)?)(?:\s+project|\s+job)?$/i,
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
