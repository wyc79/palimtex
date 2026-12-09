/**
 * Entry point VS Code loads in its Extension Host (`--extensionTestsPath`): registers the scenario
 * files in the order they run, then runs them. VS Code exits with an error when `run` throws.
 */
import { finish } from './scenario-kit.mjs';
import './scenarios/activation.mjs';
import './scenarios/document-view.mjs';
import './scenarios/render.mjs';
import './scenarios/performance.mjs';
import './scenarios/make-original.mjs';
import './scenarios/review.mjs';
import './scenarios/review-loop.mjs';
import './scenarios/text-versions.mjs';
import './scenarios/agent-changes.mjs';
import './scenarios/checkpoints.mjs';
import './scenarios/redline-against.mjs';
import './scenarios/export.mjs';
import './scenarios/todos.mjs';
import './scenarios/sidebar.mjs';
import './scenarios/setup.mjs';
import './scenarios/comment-box.mjs';

export async function run() {
  await finish();
}
