import { use } from 'react';
import { notFound } from 'next/navigation';
import { loadDocBySlug, loadDocsIndex } from '@/lib/docs-loader';
import { DocsShell } from '../DocsViewer';

export default function DocSlugPage({
  params,
}: {
  params: Promise<{ slug: string[] }>;
}) {
  const resolved = use(params);
  const slugParts = Array.isArray(resolved?.slug) ? resolved.slug : [];
  const index = loadDocsIndex();

  if (slugParts.length === 0) {
    return <DocsShell index={index} doc={null} />;
  }

  const doc = loadDocBySlug(slugParts.join('/'));
  if (!doc) {
    notFound();
    return null;
  }

  return <DocsShell index={index} doc={doc} />;
}
