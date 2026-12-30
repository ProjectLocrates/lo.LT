import { expect, test } from "vitest";
import { type KaraokeModel, type KaraokeSetup, karaokeVoices } from "./karaoke";

type State = KaraokeModel["state"];

const setup = (all: State, lead: State, light: State = "missing"): KaraokeSetup => {
  const part = (state: State) => ({
    model: { state, percent: 0, reason: "" } as KaraokeModel,
    songs: 0,
    bytes: 0,
  });
  return { all: part(all), lead: part(lead), light: part(light) };
};

test("karaoke takes out the voices asked for once their model is here, and until then the others", () => {
  expect(karaokeVoices(null, "all")).toBeNull();
  expect(karaokeVoices(setup("missing", "missing"), "lead")).toBeNull();
  expect(karaokeVoices(setup("ready", "downloading"), "lead")).toBe("all");
  expect(karaokeVoices(setup("ready", "ready"), "lead")).toBe("lead");
  expect(karaokeVoices(setup("ready", "ready"), "all")).toBe("all");
  expect(karaokeVoices(setup("missing", "ready"), "all")).toBe("lead");
});

test("until the lead singer's model is here, the chosen model for all vocals is used", () => {
  expect(karaokeVoices(setup("ready", "downloading", "ready"), "lead", "light")).toBe("light");
  expect(karaokeVoices(setup("ready", "downloading", "downloading"), "lead", "light")).toBe("all");
  expect(karaokeVoices(setup("missing", "missing", "ready"), "all")).toBe("light");
});
