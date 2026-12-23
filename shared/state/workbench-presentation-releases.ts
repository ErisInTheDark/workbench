/*
 * Exports:
 * - default presentationReleases: sealed release history for shared app presentation state.
 */
const presentationReleases = Object.freeze({
  initialPresentation: Object.freeze({ version: 1, fingerprint: "91969bb006f7130e879f4065cf839c26b5a9f4c6fe263cac1c0f52fbfe48b8e8" }),
  convergedIdentity: Object.freeze({ version: 2, fingerprint: "740760a9ab8a2556e7d0e51099e9cd21dc62abac3c2285b29c3aeefe94d395a0" }),
  draftReferences: Object.freeze({ version: 3, fingerprint: "94facea39fabbf05dc096dc1514242526e1c24f5233a8e6fa3403acfd6b1178e" }),
  hiddenLocations: Object.freeze({ version: 4, fingerprint: "d654f695934d322ca69053f49763ef2ba9ccf0a587ec942140f5a786080084bf" }),
  attachmentOrder: Object.freeze({ version: 5, fingerprint: "093d5ffa35128dd7c2cb284822db6c60202850a25029ba16145e55704cce6698" }),
  threadSnoozes: Object.freeze({ version: 6, fingerprint: "6a6c690655b29e0fe236061fe79022a09cd05746c0e786c06e1633b78ed7ac8f" }),
  threadPins: Object.freeze({ version: 7, fingerprint: "8f0042a48f79483e3396a238846cedd8c032157ee2531e23896dfdac816d9e97" }),
  threadIdentityKeys: Object.freeze({ version: 8, fingerprint: "dc756a062207b0d95bf87ae96e99cfe056339329e908c702ab4038ba26de2ee8" }),
  draftFileAttachments: Object.freeze({ version: 9, fingerprint: "d250dae1faeffe7caf7a71511b3c995ad3cc7bb8a56f5ab3185e1749258fc616" }),
  draftTitles: Object.freeze({ version: 10, fingerprint: "3b13310d7ee7487f9d8afc47a39a4cfd5af94f17abd5c6ebb5714e6ca2062e57" }),
  homeFolders: Object.freeze({ version: 11, fingerprint: "b7ed3d30fee70ad692a7a52afb1fa1e638dc40c0166036123757e09435c54887" }),
  pinnedHomeFolders: Object.freeze({ version: 12, fingerprint: "9e1c36596014c56be340a586948bd7a855cfc411e6d3dc220ae772976f18a1da" }),
  snoozedListHomeFolders: Object.freeze({ version: 13, fingerprint: "07f9af3791193f5c0781e52504005daf3de2ecf0f37e3a7f26b0799a20044b9c" }),
  snoozedFolderConversion: Object.freeze({ version: 14, fingerprint: "e751123d889cbedb74ca5cfa7a5ef389b864ee737b5d7a82bfe9da12b2a0d913" }),
  folderlessLayouts: Object.freeze({ version: 15, fingerprint: "2311b34135aae18e7f95ef11b9e10aaa5583aab7f82416ff382ac4d6692f7a3c" }),
  retiredProjectFolders: Object.freeze({ version: 16, fingerprint: "1cd0df47fcda9d97ac95a9465406b8bba91a318e0397afa1832c2c607ded5ac0" }),
  layoutSections: Object.freeze({ version: 17, fingerprint: "ecc1c71eba99421516965f6eb8b0a37856b8f61a52ccd76e54c5db78f83ae121" }),
});
export default presentationReleases;
