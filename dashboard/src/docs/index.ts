import type { ComponentType } from "react";
import HowItWorks from "./guides/how-it-works";
import IntelligenceOverview from "./guides/intelligence-overview";
import ControlCosts from "./guides/control-costs";
import SeeingWhatHappens from "./guides/seeing-what-happens";
import Caching from "./guides/caching";
import ChoosingModels from "./guides/choosing-models";
import TestBeforeYouSwitch from "./guides/test-before-you-switch";
import QualityOverTime from "./guides/quality-over-time";
import SaveMoneySafely from "./guides/save-money-safely";
import AutoRouting from "./guides/auto-routing";
import CheaperFirst from "./guides/cheaper-first-and-experiments";
import TrainingData from "./guides/training-data";
import OwnModels from "./guides/own-models";
import SecurityGuardrails from "./guides/security-guardrails";
import LimitsAndBeta from "./guides/limits-and-beta";
import Faq from "./guides/faq";
import Quickstart from "./developers/quickstart";
import Sdks from "./developers/sdks";
import PythonSdk from "./developers/python-sdk";
import Architecture from "./developers/architecture";
import Headers from "./developers/headers";
import ModelSelection from "./developers/model-selection";
import AutoRoutingRef from "./developers/auto-routing";
import CascadeRef from "./developers/cascade-and-experiments";
import CachingRef from "./developers/caching";
import FeedbackAndPrompts from "./developers/feedback-and-prompts";
import QualityData from "./developers/quality-data";
import OwnModelsRef from "./developers/own-models";
import SecurityErrors from "./developers/security-errors";
import LimitsAndFailover from "./developers/limits-and-failover";

// slug -> content component, per audience. docs.test.ts checks that this and lib/docs.ts list the same pages.
export const CONTENT: Record<string, Record<string, ComponentType>> = {
  guides: {
    "how-it-works": HowItWorks,
    "intelligence-overview": IntelligenceOverview,
    "control-costs": ControlCosts,
    "seeing-what-happens": SeeingWhatHappens,
    caching: Caching,
    "choosing-models": ChoosingModels,
    "test-before-you-switch": TestBeforeYouSwitch,
    "quality-over-time": QualityOverTime,
    "save-money-safely": SaveMoneySafely,
    "auto-routing": AutoRouting,
    "cheaper-first-and-experiments": CheaperFirst,
    "training-data": TrainingData,
    "own-models": OwnModels,
    "security-guardrails": SecurityGuardrails,
    "limits-and-beta": LimitsAndBeta,
    faq: Faq,
  },
  developers: {
    quickstart: Quickstart,
    sdks: Sdks,
    "python-sdk": PythonSdk,
    architecture: Architecture,
    headers: Headers,
    "model-selection": ModelSelection,
    "auto-routing": AutoRoutingRef,
    "cascade-and-experiments": CascadeRef,
    caching: CachingRef,
    "feedback-and-prompts": FeedbackAndPrompts,
    "quality-data": QualityData,
    "own-models": OwnModelsRef,
    "limits-and-failover": LimitsAndFailover,
    "security-errors": SecurityErrors,
  },
};
