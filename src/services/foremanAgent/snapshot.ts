export interface CrewMemberDay {
    id: number;
    fullName: string;
    phoneNumber: string;
    language: 'en' | 'es';
    lastInboundAt: Date | string | null;
    hours: number;
    ticketCount: number;
    projects: string[];
    assignedJob?: string | null;
    missingHoursTasks: string[];
}

export function firstName(fullName: string): string {
    const token = fullName.trim().split(/\s+/)[0];
    return token || fullName;
}

export function matchCrewMember(crew: CrewMemberDay[], name: string): CrewMemberDay[] {
    const q = name.trim().toLowerCase();
    if (!q) return [];
    const exact = crew.filter((m) => {
        const full = m.fullName.toLowerCase();
        return full === q || firstName(m.fullName).toLowerCase() === q;
    });
    if (exact.length > 0) return exact;
    return crew.filter((m) => {
        const full = m.fullName.toLowerCase();
        return full.includes(q) || firstName(m.fullName).toLowerCase().startsWith(q);
    });
}

function formatHours(hours: number): string {
    return hours.toFixed(1).replace(/\.0$/, '');
}

export function formatCrewSnapshot(
    crew: CrewMemberDay[],
    label: string,
    lang: 'en' | 'es',
    closing: string | null,
    projectName?: string,
): string {
    let filtered = crew;
    if (projectName) {
        filtered = crew.filter(member => matchesCrewJob(member, projectName));
        if (filtered.length === 0) {
            return lang === 'es'
                ? `No hay trabajo registrado en "${projectName}" hoy (${label}).`
                : `No work logged on "${projectName}" today (${label}).`;
        }
    }

    const totalHours = filtered.reduce((sum, m) => sum + m.hours, 0);
    const missing = filtered.filter((m) => m.missingHoursTasks.length > 0 || (m.hours === 0 && m.ticketCount === 0));
    const prefix = projectName ? `${projectName} ` : '';

    if (lang === 'es') {
        const lines = filtered.map((m) => `• ${m.fullName} — ${lineFor(m, 'es')}`);
        const head = filtered.length === 0
            ? `No tengo cuadrilla asignada para hoy (${label}).`
            : `Cuadrilla ${prefix}hoy (${label}):\n${lines.join('\n')}\n${formatHours(totalHours)}h registradas. ${missing.length} sin cerrar.`;
        return closing ? `${head}\n${closing}` : head;
    }

    const lines = filtered.map((m) => `• ${m.fullName} — ${lineFor(m, 'en')}`);
    const head = filtered.length === 0
        ? `No crew is assigned for today (${label}).`
        : `Crew ${prefix}today (${label}):\n${lines.join('\n')}\n${formatHours(totalHours)}h logged. ${missing.length} still open.`;
    return closing ? `${head}\n${closing}` : head;
}

export function matchesCrewJob(member: CrewMemberDay, job: string): boolean {
    const query = job.trim().toLowerCase();
    if (member.assignedJob) return member.assignedJob.toLowerCase().includes(query);
    return [...member.projects, ...member.missingHoursTasks]
        .some(label => label.toLowerCase().includes(query));
}

function lineFor(m: CrewMemberDay, lang: 'en' | 'es'): string {
    if (m.missingHoursTasks.length > 0) {
        const task = m.missingHoursTasks[0];
        return lang === 'es'
            ? `faltan horas${task ? ` · ${task}` : ''}`
            : `hours missing${task ? ` · ${task}` : ''}`;
    }
    if (m.ticketCount === 0 && m.hours === 0) {
        return lang === 'es' ? 'nada registrado' : 'nothing logged';
    }
    const where = m.projects.length > 0 ? ` · ${m.projects.join(', ')}` : '';
    return `${formatHours(m.hours)}h${where}`;
}

export function workerQuestion(worker: CrewMemberDay, foremanName: string, question: string): string {
    const workerFirst = firstName(worker.fullName);
    const cleanedForeman = foremanName.trim();
    const isGeneric = !cleanedForeman || /^your foreman$/i.test(cleanedForeman);
    const boss = isGeneric ? '' : firstName(cleanedForeman);
    const isQuestion = question.trim().endsWith('?') || /^(?:if|whether|is|are|did|do|does|can|could|how|when|where|what|who|si|c[oó]mo|cu[aá]ndo|d[oó]nde|qu[eé])\b/i.test(question.trim());
    if (worker.language === 'es') {
        const sender = boss ? `el capataz ${boss}` : 'tu capataz';
        return isQuestion
            ? `Hola ${workerFirst} — ${sender} tiene una pregunta: ${question}`
            : `Hola ${workerFirst} — mensaje de ${sender}: ${question}`;
    }
    const sender = boss ? `Foreman ${boss}` : 'your Foreman';
    return isQuestion
        ? `Hey ${workerFirst} — ${sender} asks: ${question}`
        : `Hey ${workerFirst} — message from ${sender}: ${question}`;
}
