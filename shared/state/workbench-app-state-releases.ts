/*
 * Exports:
 * - default appStateReleases: append-only named app-state releases and independently sealed fingerprints.
 */
function release<const Version extends number>(version: Version, fingerprint: string | null) {
  return Object.freeze({ version, fingerprint });
}

// Append new releases with a null fingerprint, then run the release inspector.
const appStateReleases = Object.freeze({
  initialAppState: release(1, "e8c5c1e35a21246bfede3342d5f02ee89323c0460bac8ca930be4425647fc40f"),
  globalPreferencesV2: release(2, "5f4b9c4b466237a43921714276f83191a4f5298dc0bd495e8355eebb49b6847c"),
  projectAndGlobalPreferences: release(3, "b5b7fedd329ee6091e90680e32489d2ba2a89edb9aa075e0eb60e89388c6c688"),
  globalPreferencesV4: release(4, "a22de782ffbb6b3408f4aead14f59eb9f6e6d0cb05950378879f90f084fe35ce"),
  globalPreferencesV5: release(5, "4e2db1b10453935cbcc74b42321c7bb1d65bf96ccffbf5b7aa358d93a48225d9"),
  globalPreferencesV6: release(6, "5a7252dedfca527c7f5bcbed0e8c972be225e739b8090a9a8ad9c0778cc36629"),
  modelPreferences: release(7, "22420d589726afbd5c121d4d82c7db498a899c93b927fb53c557702c0a2d7610"),
  providerReferences: release(8, "9dffb8602539ca72cd239d5476e9e0f204c09f1e456bdc28719a451eb94156b8"),
  projectAliases: release(9, "07d88a8a4a529b75a97a80a3474b675ccc380dac13a732778985ec32c3aa666d"),
  privateNetworking: release(10, "fd0ba1ebb1fbd4d72302d4757b84b8db0c461adb9be52a172a10ee1c148c3fcd"),
  networkModes: release(11, "d613aaa087d4ba1701e3b5909bfb34a5c89c68ffc8839d235820209bdd6b7237"),
  networkGroups: release(12, "76e73d35f255405ed42e3aa461214a53342d4c6182f75c32aa776aa6af39984e"),
  voiceInputEnabled: release(13, "93d7f16abf2f83c17a099780dc0a5624013239863433245e35ee7f57d06454bf"),
  threadCodeDetails: release(14, "ce63bff82b2e4dfae3ac5db5d250431f9472f2380a32c2c254ffe81d36372146"),
  durableDaemonRegistrations: release(15, "b593abd418c048f3249ac01a65acde30e87136214323814062e58cd32ea38a48"),
  draftImageContent: release(16, "7d51fa91521ddd7760c1d5d09e29a8aa10089b697a19c259e46206a806ffdc59"),
  modelGroupDisclosures: release(17, "e15eecd9879a69bd0b7e2e2975a5c887df96685793b5b6dc4744732604662107"),
  logicalProjectPreferences: release(18, "652efedddbb92a089513cd47dfdfdd1f0f41b3b30bb12c61da9793855c486b1b"),
  removePinPlacement: release(19, "0ce2379f89a9229a19409689417783cf8537313bb6f3159324fb6d2d0d0968ac"),
  threadGitArcProposalsOpen: release(20, "b5405e56eb9635cb6aa8cece6459f7e7454efe9bd28e1cbf7a0f3ee8c7932029"),
  threadVisOpen: release(21, "39024869c7066015e21ed070dde900315d729521375b037966bea896658b3d55"),
  composerDraftReferences: release(22, "5695acd99487d62b9d743d13e9a645ba6062c9fcc1203080d6c945366c880118"),
  lastProjectSelection: release(23, "d0f9f271f879577296f03a090e290754fb07ccc59d1c6be69defc6ebc891d1f7"),
  gitPeerSyncMode: release(24, "cb8714fe1b66e9903487689815161338840f54068e25fef854875ea2decedde5"),
  fileOpenDestinations: release(25, "308fc5a5f45708c82570e729f6d8e3d6d1405cdabe9a76c2d89c3d7612bfeb13"),
  attachmentOrder: release(26, "89bfb0d1bb03ed619a51b2ccc90b444d4aac69daec13ec8eaf06ff0b9404075c"),
  fileDraftHistory: release(27, "12c480e88156890ba2a5586bf9ea1c4ecf6742469801f465bd4d05fdd237389e"),
  userName: release(28, "31cae2bd2c7675926bd69692f7c481a858739aff75993c78e2dd5ddf58bba0f8"),
  markTags: release(29, "a1cd8c4419af799ba9ab691c2a3b59d4b58f86d308f96bcee150744b2650606d"),
  threadAnimationStyle: release(30, "f9508fa690d598edf193f50c151007c2871a9e00d4899ef6bf738d8303fc95af"),
  threadAnimationPerParagraph: release(31, "1701ccc998c312ba6a30863753c04fdc367f7ce8e07502f2b070625c13571683"),
  threadHiddenDetails: release(32, "c235be8fdf6cd191b72a23d62a6d9b3d07798be08a983bad8a6c4b0e1dc75b3d"),
  knownDaemons: release(33, "b9ea71d7a6b76e286a861068acf0d4a211ddbb41e11392d5a86126471fa76085"),
  composerLimitsDetailed: release(34, "2ef1e6b79a615039b2a5f1023bf70d4e11d4212abbadd3ff46c1a399e1504447"),
  statsPreferences: release(35, "0b31860b8558710013c73f8d3d0e55353611f4d64c2acad55092f01ee6c5d056"),
  userAway: release(36, "a0d5cb26126a694ceb4edaee3fa4317bbad4103c7ca0f31de3af4c74cb10597f"),
  questionnaireDraftSources: release(37, "1760b00b9faf018b979d0ed3ae3f3f3740790c8f30fc0b7865526882895c9867"),
  hiddenLimitAllowances: release(38, "11c5f05ac361f042f66f0a2eda25e71fe40a6260c73470d72ef6fdb2607bc736"),
  draftFileAttachments: release(39, "58a35aefb0364311e5e6fc2dbaff5a5b6eb7150381a931747bc7354e146e9e0b"),
  retiredDraftImageContent: release(40, "215f1356ce70a389b1e28f7652efd27a2d7a0fb28f62f637184e30b6ad3e451a"),
  threadDetailsHidden: release(41, "da7458b8758f78f4e61a93e2f04fc4d21eb2a4f2c5af27efae172be0f43563d8"),
  agentNames: release(42, "fc7350caf37412af3f7f97305fa5f256f60cc270933bd525046e8ff42177d413"),
  sidebarFolders: release(43, "2da9c5c74ac32a1b7a1eb3bb233631dab284f193a7ef4dddbbfab40b98bc8c07"),
  sidebarFolderDetails: release(44, "947b451421d8d7c07ad277b423eb6b4c2452befe63be1e78e6a1b0e5df4f7c45"),
  confirmHolds: release(45, "e22203125c4126ab7fcf706e339f315021a507da0362d90014643e380f6c6751"),
  threadDocks: release(46, "dd383d6678afc11ee801341b06288ecf229f732c955a5cff6739b169c8c1c234"),
  viewDocks: release(47, "20661a889981e8655518f9585608c40d83ac60ea6a0a1183bd1dbd442fa811d3"),
  retiredThreadDocks: release(48, "862d92bf90ee55be4c009e50470b318eca9c789acbf75223e68e9d7ee1d28834"),
  foldedProjectFolders: release(49, "9f739262fa841d337e68e0fb65dcba7ba2a27981973fc2b37bad9e73a3534fd6"),
  font: release(50, "f5f312cf883a1fa4e739d739bb18d27e98d271522ede1bc6055690f4449d4cd9"),
});

export default appStateReleases;
