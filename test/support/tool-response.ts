import type { DynamicToolCallOutputContentItem } from '../../src/codex/protocol/v2/DynamicToolCallOutputContentItem.ts';

export function getTextContent(items: DynamicToolCallOutputContentItem[]): string {
  const text = items.find((item): item is { type: 'inputText'; text: string } => item.type === 'inputText');
  if (!text) throw new Error('No inputText in response');
  return text.text;
}
