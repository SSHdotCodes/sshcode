import { sessionBoxActivityModels } from "./activity.ts";
import { sessionBoxLabelModels } from "./label.ts";
import { needsYouModel } from "./needsYou.ts";
import { commandWeights } from "./weights/command.ts";
import { keepWeights } from "./weights/keep.ts";
import { needsYouWeights } from "./weights/needsYou.ts";
import { topicWeights } from "./weights/topic.ts";

sessionBoxLabelModels.topic = topicWeights;
sessionBoxLabelModels.keep = keepWeights;
sessionBoxActivityModels.command = commandWeights;
needsYouModel.weights = needsYouWeights;
