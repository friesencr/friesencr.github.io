export function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function estimateReadingMinutes(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}
