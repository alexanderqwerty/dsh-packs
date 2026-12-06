import { Composition } from 'remotion';
import { Fixture } from './Fixture';

export const RemotionRoot = () => (
  <Composition
    id="Fixture"
    component={Fixture}
    durationInFrames={60}
    fps={30}
    width={1280}
    height={720}
  />
);
