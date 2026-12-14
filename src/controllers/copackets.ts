import { Context } from 'hono';
import { Sql } from 'postgres';
import { User } from '../services/auth.js';
import { getRequestBody } from '../utils/request.js';
import { formatLocationAuditLabel } from '../services/locationCheck.js';
import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';

/**
 * GET /api/copackets
 */
export async function getCOPackets(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        
        const packets = await sql`
            SELECT * FROM co_packets
            ${user.role === 'OM' ? sql`WHERE node_id = ${user.nodeId}` : sql``}
            ORDER BY created_at DESC
        `;
        
        return c.json({ packets });
    } catch (error: any) {
        console.error('[COPackets] Get error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/copackets
 */
export async function createCOPacket(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const body = await getRequestBody(c);
        const { title, gcContact, coverNote, markup, bucketIds } = body;
        
        if (!title || !bucketIds || !bucketIds.length) {
            return c.json({ error: 'Title and bucketIds are required' }, 400);
        }
        
        let targetNodeId: number | null = user.role === 'OM'
            ? user.nodeId
            : (body.nodeId ? Number(body.nodeId) : user.nodeId);

        if (!targetNodeId) {
            const [bucket] = await sql`
                SELECT node_id FROM buckets WHERE id IN ${sql(bucketIds)} LIMIT 1
            `;
            targetNodeId = bucket?.node_id ?? null;
        }

        if (!targetNodeId) {
            return c.json({ error: 'Unable to determine company for CO packet' }, 400);
        }

        const [packet] = await sql`
            INSERT INTO co_packets (node_id, title, gc_contact, status, cover_note, markup)
            VALUES (${targetNodeId}, ${title}, ${gcContact || null}, 'draft', ${coverNote || null}, ${markup || null})
            RETURNING *
        `;
        
        // Update buckets to link to this packet
        await sql`
            UPDATE buckets
            SET co_packet_id = ${packet.id}, status = 'submitted_co'
            WHERE id IN ${sql(bucketIds)}
            AND status != 'submitted_co'
        `;
        
        return c.json({ packet });
    } catch (error: any) {
        console.error('[COPackets] Create error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}

/**
 * POST /api/copackets/:id/generate
 */
export async function generateCOPacketPDF(c: Context, sql: Sql) {
    try {
        const user: User = c.get('user');
        const packetId = parseInt(c.req.param('id'));
        
        const [packet] = await sql`SELECT * FROM co_packets WHERE id = ${packetId} ${user.role === 'OM' ? sql`AND node_id = ${user.nodeId}` : sql``}`;
        if (!packet) return c.json({ error: 'Packet not found' }, 404);
        
        // Fetch tickets
        const tickets = await sql`
            SELECT b.*, m.full_name as member_name, p.name as project_name,
                   ou.full_name as location_override_by_name
            FROM buckets b
            LEFT JOIN members m ON b.member_id = m.id
            LEFT JOIN projects p ON b.project_id = p.id
            LEFT JOIN users ou ON b.location_override_by = ou.id
            WHERE b.co_packet_id = ${packetId}
        `;
        
        // Generate PDF using PDFKit
        const doc = new PDFDocument({ margin: 50 });
        const fileName = `co_packet_${packetId}_${Date.now()}.pdf`;
        
        const pdfDir = path.join(process.cwd(), 'frontend', 'public', 'pdfs');
        if (!fs.existsSync(pdfDir)) fs.mkdirSync(pdfDir, { recursive: true });
        
        const pdfPath = path.join(pdfDir, fileName);
        const stream = fs.createWriteStream(pdfPath);
        doc.pipe(stream);
        
        doc.fontSize(20).text(`Change Order Packet: ${packet.title}`, { align: 'center' });
        doc.moveDown();
        doc.fontSize(12).text(`Date: ${new Date().toLocaleDateString()}`);
        if (packet.gc_contact) doc.text(`GC Contact: ${packet.gc_contact}`);
        if (packet.cover_note) doc.text(`Cover Note: ${packet.cover_note}`);
        doc.moveDown();
        
        doc.fontSize(16).text('Included Work Tickets:');
        doc.moveDown();
        
        let totalHours = 0;
        let directConfirmedCount = 0;
        let carriedForwardCount = 0;
        let manualVerifiedCount = 0;
        let offSiteCount = 0;
        let notConfirmedCount = 0;
        
        for (const t of tickets) {
            doc.fontSize(12).text(`Ticket ID: #${t.id} - Worker: ${t.member_name || 'Unknown'}`);
            doc.fontSize(10).text(`Project: ${t.project_name || 'Unknown'}`);
            doc.text(`Description: ${t.summary || t.transcripts || 'No description'}`);
            doc.text(`Hours: ${t.hours || 0}`);
            const siteLabel = formatLocationAuditLabel(t);
            doc.text(`Site Verification: ${siteLabel}`);
            if (t.wa_received_timestamp) {
                doc.text(`Message Received (Server): ${new Date(t.wa_received_timestamp).toLocaleString('en-US')}`);
            }
            if (t.wa_sent_timestamp) {
                doc.text(`Message Sent (Provider): ${new Date(t.wa_sent_timestamp).toLocaleString('en-US')}`);
            }
            doc.moveDown();
            totalHours += parseFloat(t.hours || '0');
            if (t.location_status === 'confirmed' && t.location_source === 'manual_override') manualVerifiedCount += 1;
            else if (t.location_status === 'confirmed' && t.location_source === 'inherited') carriedForwardCount += 1;
            else if (t.location_status === 'confirmed') directConfirmedCount += 1;
            else if (t.location_status === 'off_site') offSiteCount += 1;
            else notConfirmedCount += 1;
        }
        
        doc.moveDown();
        doc.fontSize(14).text(`Total Hours: ${totalHours.toFixed(2)}`);
        doc.fontSize(10).text(
            `Site Check Breakdown — Direct GPS: ${directConfirmedCount} · Prior job check: ${carriedForwardCount} · Manual verified: ${manualVerifiedCount} · Off-site: ${offSiteCount} · Not confirmed: ${notConfirmedCount}`,
        );
        doc.fontSize(8).fillColor('#555555').text(
            'Note: Site checks reflect device-reported location at check time (or an earlier check on the same job shift) and serve as corroborating evidence alongside photos and server receipt timestamps.',
        );
        
        doc.end();
        
        await new Promise((resolve) => stream.on('finish', resolve));
        
        const pdfUrl = `/pdfs/${fileName}`;
        
        const [updated] = await sql`
            UPDATE co_packets SET pdf_url = ${pdfUrl}, status = 'submitted' WHERE id = ${packetId} RETURNING *
        `;
        
        return c.json({ packet: updated });
    } catch (error: any) {
        console.error('[COPackets] Generate error:', error);
        return c.json({ error: 'Internal server error' }, 500);
    }
}
