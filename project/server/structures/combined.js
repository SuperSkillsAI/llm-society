// One face for the server's destructible things: the built structures (server/structures/structures.js)
// and the track-wall sections (server/world/wallSections.js). It has the same methods as `structures`,
// so the rest of the server can be handed this object in its place. Section ids start with 'tw-';
// everything else goes to structures. Sections are not in list(): viewers read them from layout.json.
export function createCombinedStructures(structures, sections) {
  const isSection = (id) => typeof id === 'string' && id.startsWith('tw-');

  return {
    list() {
      return structures.list();
    },

    listBroken() {
      return sections.listBroken();
    },

    get(id) {
      return structures.get(id) ?? sections.get(id);
    },

    near(feet, r) {
      return [...structures.near(feet, r), ...sections.near(feet, r)].sort((a, b) => a.distance - b.distance);
    },

    startBuild(args) {
      return structures.startBuild(args);
    },

    startDamage(id, by) {
      return isSection(id) ? sections.startDamage(id, by) : structures.startDamage(id, by);
    },

    stopDamage(id, by) {
      return isSection(id) ? sections.stopDamage(id, by) : structures.stopDamage(id, by);
    },

    async tick(dt) {
      await Promise.all([structures.tick(dt), sections.tick(dt)]);
    },

    // one unsubscribe function that removes the listener from both emitters
    on(event, fn) {
      const offStructures = structures.on(event, fn);
      const offSections = sections.on(event, fn);
      return () => {
        offStructures();
        offSections();
      };
    },

    async save() {
      await Promise.all([structures.save(), sections.save()]);
    },

    ready() {
      return Promise.all([structures.ready?.(), sections.ready()]);
    },
  };
}
