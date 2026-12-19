# AIRI motion sources

The local conversion uses the AIRI checkout supplied for MYRAA. Run `node scripts/import-airi-motion.mjs "<path to airi-main>"` from the MYRAA source root to regenerate `clips.json` when the sources change. Normal builds and playback do not need the checkout.

- `packages/stage-ui-three/src/assets/vrm/animations/idle_loop.vrma` supplies the idle rotations. The converter removes the initial pose and combines intermediate bones.
- `packages/stage-ui/src/assets/live2d/models/hiyori_pro_zh.zip` contains the Hiyori PRO sample by Live2D, illustrated by Kani Biimu. The converter adapts selected head, torso and arm curves from the ten motion files. MYRAA assigns the gestures to emotions and adds its own face, gaze and hand animation. Curious and thinking use different portions of motion 05.
- `packages/stage-ui-mmd/src/constants/actions.ts` supplies the reference for the emotion names. MYRAA uses its own text cues to select a reaction.

The AIRI repository notice ships in `public/licenses/airi-motion.txt`. The Live2D sample has separate terms in the archive's `ReadMe.txt` and [sample data page](https://www.live2d.com/zh-CHS/download/sample-data/). Review the applicable terms before redistributing derived motions. The local conversion includes no model meshes, textures or audio.
