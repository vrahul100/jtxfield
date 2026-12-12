import { Sql } from 'postgres';

export interface TransactionData {
    bucketId: number;
    companyId: number;
    userId: number;
    projectId: number | null;
    job: string | null;
    time: number | null; // hours
    labor: string | null;
    material: string | null;
    evidence: string | null;
    scopeDescription: string | null;
}

/**
 * Extract transaction from a submitted bucket
 */
export async function extractTransactionFromBucket(sql: Sql, bucketId: number): Promise<void> {
    const [bucket] = await sql`
        SELECT 
            b.*,
            m.company_id as node_id,
            m.id as member_id
        FROM buckets b
        JOIN members m ON b.member_id = m.id
        WHERE b.id = ${bucketId}
    `;

    if (!bucket) {
        console.error(`[TxnExtraction] Bucket #${bucketId} not found`);
        return;
    }

    // PRIORITY 0: Explicit bucket.hours (set by worker or manager override)
    let time: number | null = null;
    if (bucket.hours !== undefined && bucket.hours !== null && bucket.hours !== '') {
        const parsedBucketHours = Number(bucket.hours);
        if (Number.isFinite(parsedBucketHours) && parsedBucketHours >= 0) {
            time = parsedBucketHours;
        }
    }

    // PRIORITY 1: Use AI extracted_data if available
    let material: string | null = null;
    let extracted: any = null;

    const extractionSource = bucket.extracted_data || bucket.ai_response;
    if (extractionSource) {
        try {
            extracted = typeof extractionSource === 'string'
                ? JSON.parse(extractionSource)
                : extractionSource;

            // Use AI-extracted hours only if bucket.hours was not already set
            if (time === null && extracted?.hoursWorked !== undefined && extracted?.hoursWorked !== null) {
                const parsedTime = Number(extracted.hoursWorked);
                if (!isNaN(parsedTime)) {
                    time = parsedTime;
                    console.log(`[TxnExtraction] Using AI-extracted hours: ${time}`);
                }
            }

            // Use AI-extracted materials
            if (extracted?.materialsUsed && Array.isArray(extracted.materialsUsed) && extracted.materialsUsed.length > 0) {
                material = extracted.materialsUsed.join(', ');
                console.log(`[TxnExtraction] Using AI-extracted materials: ${material}`);
            }
        } catch (e) {
            console.warn(`[TxnExtraction] Failed to parse extraction data:`, e);
        }
    }

    // PRIORITY 2: Fallback to conversation history parsing (if AI data missing)
    if (!time && bucket.conversation_history) {
        try {
            const history = typeof bucket.conversation_history === 'string'
                ? JSON.parse(bucket.conversation_history)
                : bucket.conversation_history;

            for (const msg of history) {
                if (msg.role === 'user') {
                    // Look for hours in user messages - improved regex
                    const hoursMatch = msg.content?.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h\b)/i);
                    if (hoursMatch) {
                        time = parseFloat(hoursMatch[1]);
                        break;
                    }
                    // Also check for standalone numbers that might be hours
                    const numberMatch = msg.content?.trim().match(/^(\d+(?:\.\d+)?)$/);
                    if (numberMatch && !time) {
                        time = parseFloat(numberMatch[1]);
                    }
                }
            }
        } catch (e) {
            console.warn(`[TxnExtraction] Failed to parse conversation_history:`, e);
        }
    }

    // PRIORITY 3: Fallback to regex parsing (scan raw_text AND transcripts)
    if (!time) {
        const combinedContext = [
            bucket.raw_text,
            ...(Array.isArray(bucket.transcripts) ? bucket.transcripts : 
               (typeof bucket.transcripts === 'string' ? JSON.parse(bucket.transcripts || '[]') : []))
        ].filter(Boolean).join(' ');

        // Improved regex: catches "6.5 hours", "6.5h", "6.5 hrs", "6.5 hours worked"
        const hoursMatch = combinedContext.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h\b)/i);
        if (hoursMatch) {
            time = parseFloat(hoursMatch[1]);
            console.log(`[TxnExtraction] Found hours via regex in combined context: ${time}`);
        }
    }

    // Extract materials from raw_text AND transcripts if not from AI
    if (!material) {
        const combinedContext = [
            bucket.raw_text,
            ...(Array.isArray(bucket.transcripts) ? bucket.transcripts : 
               (typeof bucket.transcripts === 'string' ? JSON.parse(bucket.transcripts || '[]') : []))
        ].filter(Boolean).join(' ');

        // Simple material extraction - looks for common construction materials
        const materialWords = combinedContext.match(/\b(rebar|wire|concrete|lumber|steel|brick|drywall|paint|nails|screws|wood|metal|pipe|cable|copper|pvc|outlets|wires|drains)\b/gi);
        if (materialWords && materialWords.length > 0) {
            material = [...new Set(materialWords.map((m: string) => m.toLowerCase()))].join(', ');
        }
    }

    // Extract labor description - Priority: bucket.summary > AI Summary > Raw Text
    const scopeDescription = bucket.summary || extracted?.summary || bucket.raw_text || null;
    const labor = scopeDescription && time !== null ? `${scopeDescription} for ${time}h` : scopeDescription;
    const jobTitle = scopeDescription && time !== null
        ? `${scopeDescription} - ${time}h`
        : (scopeDescription || bucket.projectNameRaw || bucket.project_name_raw || null);

    // Use AI-extracted materials if available
    if (extracted?.materialsUsed && Array.isArray(extracted.materialsUsed) && extracted.materialsUsed.length > 0) {
        material = extracted.materialsUsed.join(', ');
    }

    // Build evidence JSON (images + audio)
    let evidence: string | null = null;
    const evidenceItems: string[] = [];
    if (bucket.image_urls) {
        try {
            const images = typeof bucket.image_urls === 'string' ? JSON.parse(bucket.image_urls) : bucket.image_urls;
            if (Array.isArray(images)) evidenceItems.push(...images);
        } catch { /* ignore */ }
    }
    if (bucket.audio_urls) {
        try {
            const audio = typeof bucket.audio_urls === 'string' ? JSON.parse(bucket.audio_urls) : bucket.audio_urls;
            if (Array.isArray(audio)) evidenceItems.push(...audio);
        } catch { /* ignore */ }
    }
    if (evidenceItems.length > 0) {
        evidence = JSON.stringify(evidenceItems);
    }

    // Upsert transaction (avoid duplicates if bucket was already submitted and then edited/re-approved)
    const existing = await sql`SELECT id FROM txns WHERE bucket_id = ${bucketId} LIMIT 1`;
    if (existing.length > 0) {
        await sql`
            UPDATE txns
            SET project_id = ${bucket.project_id},
                job = ${jobTitle},
                time = ${time},
                labor = ${labor},
                material = COALESCE(${material}, material),
                evidence = COALESCE(${evidence}, evidence),
                scope_description = ${scopeDescription},
                status = 'COMPLETED',
                potential_change = ${bucket.potential_change || false}
            WHERE bucket_id = ${bucketId}
        `;
        console.log(`[TxnExtraction] Updated transaction for bucket #${bucketId} - time: ${time}`);
    } else {
        await sql`
            INSERT INTO txns (
                bucket_id,
                company_id,
                user_id,
                project_id,
                job,
                time,
                labor,
                material,
                evidence,
                scope_description,
                status,
                potential_change
            ) VALUES (
                ${bucketId},
                ${bucket.node_id},
                ${bucket.member_id},
                ${bucket.project_id},
                ${jobTitle},
                ${time},
                ${labor},
                ${material},
                ${evidence},
                ${scopeDescription},
                'COMPLETED',
                ${bucket.potential_change || false}
            )
        `;
        console.log(`[TxnExtraction] Created transaction for bucket #${bucketId} - time: ${time}, materials: ${material}`);
    }
}
