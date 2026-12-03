import { Amplify, type ResourcesConfig } from 'aws-amplify';
import { generateClient } from 'aws-amplify/data';
import type { Schema } from '../../amplify/data/resource';

type AmplifyOutputs = ResourcesConfig & {
  data?: {
    url?: string;
    [key: string]: unknown;
  };
};

const outputModules = import.meta.glob('../amplify_outputs.json', {
  eager: true,
  import: 'default'
});
const outputs = Object.values(outputModules)[0] as AmplifyOutputs | undefined;

if (outputs) {
  const backendUrl = import.meta.env.AMPLIFY_BACKEND_URL;
  const configuration = backendUrl && outputs.data
    ? { ...outputs, data: { ...outputs.data, url: backendUrl } }
    : outputs;
  Amplify.configure(configuration);
}

export const client = generateClient<Schema>();
