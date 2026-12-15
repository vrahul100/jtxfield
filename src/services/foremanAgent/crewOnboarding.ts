import type { TransactionSql } from 'postgres';
import { matchProjectInText, type CrewProjectInfo } from '../../harness/crew.js';
import { matchProjectWithJev } from '../../harness/jevOpenRouter.js';
import { contactPhone, isContactCardType, type WorkerContact } from '../vcard.js';

type Language = 'en' | 'es';
type Media = { url: string; contentType: string };

export type CrewOnboardingCommand =
    | { kind: 'add'; worker: WorkerContact; job?: string; language?: Language }
    | { kind: 'contact'; mediaUrl: string; job?: string }
    | { kind: 'job'; job: string }
    | { kind: 'invalid' };

const ADD_COMMAND = /^(add|añade|agrega|añadir|agregar)(?:\s+|$)/i;
const JOB_REPLY = /^(?:job|obra|trabajo)\s*:\s*(.+)$/i;
const ADD_FIELDS = /^(.+?)\s+(\+?\(?\d[\d(). -]{6,28})(?:\s+(?:to|al?|en)\s+(.+))?$/i;

export function parseCrewOnboarding(text: string, media: readonly Media[]): CrewOnboardingCommand | null {
    const message = text.trim();
    const job = JOB_REPLY.exec(message)?.[1].trim();
    const cards = media.filter(item => isContactCardType(item.contentType));
    if (cards.length) {
        return cards.length === 1 ? { kind: 'contact', mediaUrl: cards[0].url, job } : { kind: 'invalid' };
    }
    if (media.length) return null;
    if (job) return { kind: 'job', job };

    const prefix = ADD_COMMAND.exec(message);
    if (!prefix) return null;
    const rest = message.slice(prefix[0].length);
    const match = ADD_FIELDS.exec(rest);
    // Ordinary corrections such as “Add 2 hours” continue through work logging.
    if (!match && rest && !/\+?\d[\d ().-]{6,}|^(?:worker|crew member|trabajador)\b/i.test(rest)) return null;
    if (!match) return { kind: 'invalid' };
    const name = match[1].replace(/^(?:worker|crew member|trabajador)\s+/i, '').trim();
    const phone = contactPhone(match[2]);
    if (!phone || !/\p{L}/u.test(name) || name.length > 100) return { kind: 'invalid' };
    return {
        kind: 'add',
        worker: { name, phone },
        job: match[3]?.trim(),
        language: prefix[1].toLowerCase() === 'add' ? undefined : 'es',
    };
}

interface Foreman {
    id: number;
    company_id: number;
    phone_number: string;
    language_preference?: string | null;
    isWebOffice?: boolean;
}

interface Job {
    id: number;
    name: string;
    aliases: string | null;
}

function jobKey(value: string): string {
    return value.normalize('NFD').replace(/\p{M}/gu, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function parseAliases(raw: string | null): string[] {
    if (!raw || !raw.trim()) return [];
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed.map((a) => String(a).trim()).filter(Boolean);
        } catch {
            // fall through to CSV split
        }
    }
    return trimmed.split(',').map((a) => a.trim()).filter(Boolean);
}

async function matchingJob(
    jobs: Job[],
    requested: string,
    opts?: { nodeId?: number; language?: Language },
): Promise<Job | undefined> {
    const clean = requested.trim();
    const key = jobKey(clean);

    // 1. Exact name, alias, #id, or raw id
    const exactMatches = jobs.filter(job => [job.name, ...parseAliases(job.aliases), String(job.id), `#${job.id}`]
        .some(label => jobKey(label) === key));
    if (exactMatches.length === 1) return exactMatches[0];

    // 2. 1-based numbered picker reply ("1", "2")
    const numMatch = clean.match(/^(\d+)\.?$/);
    if (numMatch) {
        const idx = parseInt(numMatch[1], 10) - 1;
        if (idx >= 0 && idx < jobs.length) return jobs[idx];
    }

    // 3. System 0 fuzzy/token match ("Westside" -> "Westside Mall Expansion")
    const candidates: CrewProjectInfo[] = jobs.map((j) => ({
        scopeRef: String(j.id),
        projectId: j.id,
        name: j.name,
        aliases: parseAliases(j.aliases),
    }));
    const fuzzy = matchProjectInText(clean, candidates);
    if (fuzzy) {
        return jobs.find((j) => String(j.id) === fuzzy.scopeRef);
    }

    // 4. System 1 Jev bounded-choice fallback (nicknames / translations)
    if (opts?.nodeId && process.env.NODE_ENV !== 'test') {
        const jev = await matchProjectWithJev({
            nodeId: opts.nodeId,
            text: clean,
            language: opts.language ?? 'en',
            projects: candidates,
        });
        if (jev) {
            return jobs.find((j) => String(j.id) === jev.scopeRef);
        }
    }

    return undefined;
}

/**
 * Checks whether the foreman has a live pending contact draft waiting for a site choice,
 * allowing them to reply simply "1", "2", or "Westside" without the "Job:" prefix.
 */
export async function hasPendingCrewContactDraft(
    sql: { (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> },
    nodeId: number,
    foremanId: number,
): Promise<boolean> {
    try {
        const rows = await sql`
            SELECT worker_name FROM foreman_contact_drafts
            WHERE node_id = ${nodeId} AND foreman_id = ${foremanId} AND expires_at > NOW()
            LIMIT 1
        `;
        return Array.isArray(rows) && rows.length > 0;
    } catch {
        return false;
    }
}

export async function applyCrewOnboarding(
    tx: TransactionSql,
    foreman: Foreman,
    command: CrewOnboardingCommand,
    card: WorkerContact | null,
): Promise<string> {
    const es = foreman.language_preference === 'es' || (command.kind === 'add' && command.language === 'es');
    const example = es ? 'Agrega Juan Pérez +12025550123 a Westside' : 'Add Juan Perez +12025550123 to Westside';
    if (command.kind === 'invalid' || (command.kind === 'contact' && !card)) {
        return es
            ? `Comparte un contacto con un solo número móvil o escribe: ${example}.`
            : `Share a contact with one mobile number, or text: ${example}.`;
    }

    const nodeId = foreman.company_id;
    if (!foreman.isWebOffice) {
        const [authorized] = await tx`
            SELECT id FROM members WHERE id = ${foreman.id} AND company_id = ${nodeId}
                AND status = 'active' AND member_kind = 'foreman' FOR UPDATE
        `;
        if (!authorized) return es ? 'Solo un capataz activo puede agregar trabajadores.' : 'Only an active foreman can add workers.';
    }

    let worker = command.kind === 'add' ? command.worker : card;
    let language: Language = es ? 'es' : 'en';
    if (command.kind === 'job') {
        const [draft] = await tx<{ worker_name: string; worker_phone: string; language: Language }[]>`
            SELECT worker_name, worker_phone, language FROM foreman_contact_drafts
            WHERE node_id = ${nodeId} AND foreman_id = ${foreman.id} AND expires_at > NOW()
        `;
        if (!draft) {
            return es ? `Primero comparte un contacto o escribe: ${example}.` : `Share a contact first, or text: ${example}.`;
        }
        worker = { name: draft.worker_name, phone: draft.worker_phone };
        language = draft.language;
    }
    if (!worker || worker.phone === foreman.phone_number) {
        return es ? 'Comparte el número del trabajador.' : 'Share the worker’s number.';
    }

    const jobs = await tx<Job[]>`
        SELECT id, name, aliases FROM projects
        WHERE node_id = ${nodeId} AND is_active IS TRUE AND is_inbox IS NOT TRUE
        ORDER BY name, id
    `;
    if (!jobs.length) return es ? 'Tu equipo no tiene obras activas.' : 'Your team has no active jobs.';
    const job = command.job
        ? await matchingJob(jobs, command.job, { nodeId, language })
        : jobs.length === 1 ? jobs[0] : undefined;
    if (!job) {
        if (command.kind !== 'job' && foreman.id > 0) {
            await tx`
                INSERT INTO foreman_contact_drafts (node_id, foreman_id, worker_name, worker_phone, language, expires_at)
                VALUES (${nodeId}, ${foreman.id}, ${worker.name}, ${worker.phone}, ${language}, NOW() + INTERVAL '30 minutes')
                ON CONFLICT (node_id, foreman_id) DO UPDATE SET
                    worker_name = EXCLUDED.worker_name, worker_phone = EXCLUDED.worker_phone,
                    language = EXCLUDED.language, expires_at = EXCLUDED.expires_at
            `;
        }
        const numbered = jobs.slice(0, 8).map((entry, idx) => `${idx + 1}. ${entry.name}`).join('\n');
        return es
            ? `¿En qué obra trabaja ${worker.name}?\n${numbered}\nResponde con el número o nombre de la obra.`
            : `Which job is ${worker.name} working on?\n${numbered}\nReply with the number or site name.`;
    }

    const [added] = await tx<{ full_name: string }[]>`
        INSERT INTO members
            (phone_number, full_name, company_id, language_preference, domain, status, member_kind,
             last_confirmed_project_id, project_confirmed_at, onboarded_at)
        SELECT ${worker.phone}, ${worker.name}, p.node_id, ${language}, 'construction', 'active', 'worker',
            p.id, NOW(), NOW()
        FROM projects p WHERE p.id = ${job.id} AND p.node_id = ${nodeId} AND p.is_active IS TRUE AND p.is_inbox IS NOT TRUE
        ON CONFLICT (phone_number) DO UPDATE SET
            full_name = COALESCE(NULLIF(members.full_name, 'New User'), EXCLUDED.full_name),
            company_id = EXCLUDED.company_id,
            status = 'active',
            member_kind = COALESCE(members.member_kind, 'worker'),
            language_preference = COALESCE(members.language_preference, EXCLUDED.language_preference),
            domain = COALESCE(members.domain, EXCLUDED.domain),
            last_confirmed_project_id = EXCLUDED.last_confirmed_project_id,
            project_confirmed_at = NOW(),
            pending_node_id = NULL,
            onboarded_at = COALESCE(members.onboarded_at, EXCLUDED.onboarded_at)
        WHERE COALESCE(members.member_kind, 'worker') = 'worker' AND members.status IN ('active', 'pending')
            AND (members.company_id IS NULL OR members.company_id = EXCLUDED.company_id)
            AND (members.pending_node_id IS NULL OR members.pending_node_id = EXCLUDED.company_id)
        RETURNING full_name
    `;
    if (!added) {
        return es ? 'No pude agregar ese número. Pide a tu administrador que revise el registro.'
            : 'I couldn’t add that number. Ask your office manager to check the roster.';
    }
    // A direct add should not discard an unrelated contact waiting for its job.
    if (foreman.id > 0) {
        await tx`
            DELETE FROM foreman_contact_drafts
            WHERE node_id = ${nodeId} AND foreman_id = ${foreman.id} AND worker_phone = ${worker.phone}
        `;
    }
    return es ? `Agregué a ${added.full_name} a ${job.name}. Ya puede escribir a este WhatsApp para registrar su trabajo.`
        : `Added ${added.full_name} to ${job.name}. They can text this WhatsApp number to start logging work.`;
}
