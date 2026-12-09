/** A stable id per object (query keys hash like JSON, so functions can't tell two sources apart). */
const objectIds = new WeakMap<object, number>();
let nextObjectId = 0;
export function objectKey(o: object): number {
  let id = objectIds.get(o);
  if (id === undefined) {
    nextObjectId += 1;
    id = nextObjectId;
    objectIds.set(o, id);
  }
  return id;
}
