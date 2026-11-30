import { loadDocsIndex } from '@/lib/docs-loader';
import { DocsShell } from './DocsViewer';

export default function DocsIndexPage() {
  const index = loadDocsIndex();
  return <DocsShell index={index} doc={null} />;
}
