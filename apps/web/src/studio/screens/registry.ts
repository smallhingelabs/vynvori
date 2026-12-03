// The screen registry of the M6a mock Studio: ST-00 to ST-17 mapped to the one component group that renders each.
// SM0 ships typed stubs for the four groups. SM4 to SM7 each replace exactly one group file and keep its export name, so this file does not change
// when a group is built. SM8 edits this file only to wire the project routes.
import type { ComponentType } from "react";
import { ConceptsScreen } from "./concepts";
import { EntryScreen } from "./entry";
import { FinishScreen } from "./finish";
import { PlanningScreen } from "./planning";
import type { StudioScreenProps } from "../types";

export type ScreenGroup = "entry" | "planning" | "concepts" | "finish";
export type ScreenEntry = Readonly<{ group: ScreenGroup; title: string; Component: ComponentType<StudioScreenProps> }>;

const entry = (title: string): ScreenEntry => ({ group: "entry", title, Component: EntryScreen });
const planning = (title: string): ScreenEntry => ({ group: "planning", title, Component: PlanningScreen });
const concepts = (title: string): ScreenEntry => ({ group: "concepts", title, Component: ConceptsScreen });
const finish = (title: string): ScreenEntry => ({ group: "finish", title, Component: FinishScreen });

export const SCREEN_REGISTRY: Readonly<Record<string, ScreenEntry>> = Object.freeze({
  "ST-00": entry("Entry and creation mode"),
  "ST-01": entry("Guide Me"),
  "ST-02": entry("Create Freely"),
  "ST-03": entry("Brief review and sign-in boundary"),
  "ST-04": planning("Director planning"),
  "ST-05": planning("Three-direction plan review"),
  "ST-06": planning("Offer choice"),
  "ST-07": planning("Promotional preview"),
  "ST-08": planning("Package quote and consent"),
  "ST-09": concepts("Concept progress"),
  "ST-10": concepts("Partial concepts and resolution"),
  "ST-11": concepts("Concept comparison and selection"),
  "ST-12": finish("Guided refinement 1"),
  "ST-13": finish("Guided refinement 2"),
  "ST-14": finish("Final readiness and quote"),
  "ST-15": finish("Final unavailable"),
  "ST-16": finish("Final execution and review"),
  "ST-17": finish("History and next action"),
});
