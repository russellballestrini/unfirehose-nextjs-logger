import { NextRequest, NextResponse } from 'next/server';
import { jsonError } from '@/lib/json-error';
import { getDb, UNFIREHOSE_DIR } from '@unturf/unfirehose/db/schema';
import { createHash } from 'crypto';
import { mkdirSync, writeFileSync, unlinkSync, existsSync } from 'fs';
import path from 'path';

/* eslint-disable @typescript-eslint/no-explicit-any */

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

const ATTACHMENTS_DIR = path.join(UNFIREHOSE_DIR, 'attachments');

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const todoId = formData.get('todoId');
    if (!todoId) {
      return jsonError('todoId required', 400);
    }

    const files = formData.getAll('files') as File[];
    if (files.length === 0) {
      return jsonError('no files provided', 400);
    }

    // Validate sizes before processing
    for (const file of files) {
      if (file.size > MAX_FILE_SIZE) {
        return NextResponse.json(
          { error: `file "${file.name}" exceeds 10MB limit (${file.size} bytes)` },
          { status: 400 }
        );
      }
    }

    mkdirSync(ATTACHMENTS_DIR, { recursive: true });

    // Read buffers before opening the synchronous SQLite transaction.
    const prepared = await Promise.all(
      files.map(async (file) => {
        const buffer = Buffer.from(await file.arrayBuffer());
        const hash = createHash('sha256').update(buffer).digest('hex');
        return {
          buffer,
          hash,
          filename: file.name,
          mimeType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
        };
      }),
    );

    const db = getDb();
    const now = new Date().toISOString();
    const attachments: any[] = [];

    const insert = db.prepare(`
      INSERT INTO todo_attachments (todo_id, filename, mime_type, size_bytes, hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const storeFiles = db.transaction(() => {
      for (const item of prepared) {
        const destPath = path.join(ATTACHMENTS_DIR, item.hash);
        if (!existsSync(destPath)) {
          writeFileSync(destPath, item.buffer);
        }

        const result = insert.run(
          Number(todoId), item.filename, item.mimeType,
          item.sizeBytes, item.hash, now
        );

        attachments.push({
          id: Number(result.lastInsertRowid),
          todoId: Number(todoId),
          filename: item.filename,
          mimeType: item.mimeType,
          sizeBytes: item.sizeBytes,
          hash: item.hash,
        });
      }
    });
    storeFiles();

    return NextResponse.json({ ok: true, attachments });
  } catch (err: any) {
    return jsonError(err.message, 500);
  }
}

export async function GET(request: NextRequest) {
  try {
    const url = request.nextUrl;
    const todoId = url.searchParams.get('todoId');
    if (!todoId) {
      return jsonError('todoId required', 400);
    }

    const db = getDb();
    const rows = db.prepare(
      'SELECT * FROM todo_attachments WHERE todo_id = ? ORDER BY created_at DESC'
    ).all(Number(todoId)) as any[];

    const attachments = rows.map((r) => ({
      id: r.id,
      todoId: r.todo_id,
      filename: r.filename,
      mimeType: r.mime_type,
      sizeBytes: r.size_bytes,
      hash: r.hash,
      createdAt: r.created_at,
    }));

    return NextResponse.json({ attachments });
  } catch (err: any) {
    return jsonError(err.message, 500);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const db = getDb();
    const body = await request.json();
    const { id } = body;
    if (!id) {
      return jsonError('id required', 400);
    }

    // Wrap lookup, DB delete, reference count check, and file unlink in a
    // single SQLite transaction so concurrent uploads of the same hash cannot
    // race between the count check and unlinkSync.
    const deleteAndCleanup = db.transaction((attachmentId: unknown) => {
      const attachment = db.prepare(
        'SELECT hash FROM todo_attachments WHERE id = ?'
      ).get(attachmentId) as { hash: string } | undefined;

      if (!attachment) return null;

      db.prepare('DELETE FROM todo_attachments WHERE id = ?').run(attachmentId);

      // Check if any other rows reference this hash. tool_results shares this
      // blob store, and its payloads are unrecoverable once Claude Code's
      // cleanup sweep removes the on-disk original — so it counts as a holder.
      const remaining = db.prepare(
        `SELECT (SELECT COUNT(*) FROM todo_attachments WHERE hash = ?)
              + (SELECT COUNT(*) FROM tool_results WHERE hash = ?) AS c`
      ).get(attachment.hash, attachment.hash) as { c: number };

      if (remaining.c === 0) {
        const filePath = path.join(ATTACHMENTS_DIR, attachment.hash);
        if (existsSync(filePath)) {
          unlinkSync(filePath);
        }
      }

      return attachment.hash;
    });

    const deletedHash = deleteAndCleanup(id);
    if (!deletedHash) {
      return jsonError('attachment not found', 404);
    }

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return jsonError(err.message, 500);
  }
}
