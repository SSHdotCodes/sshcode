"use strict";

// expo-sharing and expo-widgets each add an "Info.plist" to their extension's group, and the
// project library reuses one file reference for both (same relative path). Xcode 27.1+ refuses
// a reference that belongs to more than one group ("Unable to read project"). Each later group
// gets its own copy of the reference; build settings name each Info.plist by path, so nothing
// else changes.
//
// ORDERING: list this plugin BEFORE expo-sharing and expo-widgets. Expo runs same-type mods in
// reverse registration order, so this executes after both groups exist.

const { withXcodeProject } = require("expo/config-plugins");

const isComment = (key) => key.endsWith("_comment");

function giveEachGroupItsOwnFileRefs(project) {
  const objects = project.hash.project.objects;
  const groups = objects.PBXGroup ?? {};
  const fileRefs = objects.PBXFileReference ?? {};
  const owner = new Map();
  for (const [groupId, group] of Object.entries(groups)) {
    if (isComment(groupId) || !Array.isArray(group?.children)) continue;
    group.children = group.children.map((child) => {
      const ref = fileRefs[child.value];
      if (ref === undefined) return child;
      if (!owner.has(child.value)) {
        owner.set(child.value, groupId);
        return child;
      }
      const copyId = project.generateUuid();
      fileRefs[copyId] = { ...ref };
      fileRefs[`${copyId}_comment`] = fileRefs[`${child.value}_comment`] ?? child.comment;
      return { value: copyId, comment: child.comment };
    });
  }
  return project;
}

module.exports = function withUniqueGroupFileRefs(config) {
  return withXcodeProject(config, (cfg) => {
    giveEachGroupItsOwnFileRefs(cfg.modResults);
    return cfg;
  });
};
module.exports.giveEachGroupItsOwnFileRefs = giveEachGroupItsOwnFileRefs;
