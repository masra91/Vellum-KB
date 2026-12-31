export function entityHref(id: string, spaceId?: string) {
  const params = new URLSearchParams({ entity: id });
  if (spaceId) params.set('space', spaceId);
  return '#entity?' + params;
}
