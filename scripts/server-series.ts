export function series(version: string) {
  const match = /^(\d{2})\.(1[0-2]|[1-9])(?:\.\d+)*(?:[-+\s].*)?$/.exec(
    version.trim(),
  );
  return match ? Number(match[1]) * 12 + Number(match[2]) : undefined;
}
