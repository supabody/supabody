import { describe, expect, it } from "vitest";
import { estimateWorkout, flattenBlocks } from "./planning.js";
import { countSets, prescriptionFromBlocks, strengthGroups, strengthPrescriptionSchema, strengthToBlocks, trackingTypeOf } from "./strength-plan.js";

const workout = strengthPrescriptionSchema.parse([
  { exerciseId: "Goblet_Squat", name: "Goblet Squat", note: "Chest up", restSeconds: 90, sets: [{ reps: 10, weightKg: 16 }, { reps: 10, weightKg: 16 }, { reps: 10, weightKg: 16 }] },
  { name: "Dumbbell Bench Press", supersetGroup: "a", restSeconds: 60, sets: [{ reps: 8, weightKg: 13.5 }, { reps: 8, weightKg: 13.5 }] },
  { name: "One-Arm Row", supersetGroup: "A", sets: [{ reps: 10, weightKg: 13.5, target: { scale: "rir", value: 2 } }, { reps: 10, weightKg: 13.5, target: { scale: "rir", value: 2 } }] },
  { name: "Side Plank", perSide: true, sets: [{ durationS: 40 }, { durationS: 40 }] },
]);

describe("strength prescriptions", () => {
  it("checks supersets and set counts", () => {
    const parse = (value: unknown) => strengthPrescriptionSchema.safeParse(value).success;
    expect(parse([{ name: "A", supersetGroup: "A", sets: [{ reps: 5 }] }])).toBe(false);
    expect(parse([{ name: "A", supersetGroup: "A", sets: [{ reps: 5 }] }, { name: "B", sets: [{ reps: 5 }] }, { name: "C", supersetGroup: "A", sets: [{ reps: 5 }] }])).toBe(false);
    expect(parse([{ name: "A", sets: [{ weightKg: 50 }] }])).toBe(false);
    expect(parse([{ name: "A", sets: [{ reps: 8, repsMax: 6 }] }])).toBe(false);
    expect(parse([{ name: "A", sets: [{ reps: 8, target: { scale: "rpe", value: 7.3 } }] }])).toBe(false);
    expect(parse(Array.from({ length: 5 }, (_, i) => ({ name: `E${i}`, sets: Array.from({ length: 17 }, () => ({ reps: 5 })) })))).toBe(false);
    expect(strengthGroups(workout).map((group) => group.length)).toEqual([1, 2, 1]);
    expect(countSets(workout)).toBe(9);
  });

  it("writes rounds with rests and folds identical rounds into repeats", () => {
    const blocks = strengthToBlocks(workout);
    expect(blocks.map((block) => [block.name, block.repeat])).toEqual([["Goblet Squat", 1], ["Goblet Squat", 2], ["Superset A", 2], ["Side Plank", 2]]);
    expect(blocks[0]!.steps).toEqual([
      { name: "Goblet Squat", intensity: "active", endType: "reps", endValue: 10, estimatedSeconds: 45, notes: "Chest up", strength: { exercise: "Goblet Squat", weightKg: 16 } },
      { name: "Rest", intensity: "rest", endType: "time", endValue: 90 },
    ]);
    // The cue is on the first round only, so the later rounds fold into a repeat.
    // A superset round: one set of each, a short switch between them, then the rest.
    expect(blocks[2]!.steps.map((step) => step.name)).toEqual(["Dumbbell Bench Press", "Switch", "One-Arm Row", "Rest"]);
    expect(blocks[2]!.steps[2]!.strength).toEqual({ exercise: "One-Arm Row", weightKg: 13.5, repsInReserve: 2 });
    // Per side doubles the time; rest defaults to 90 s.
    expect(blocks[3]!.steps).toEqual([{ name: "Side Plank", intensity: "active", endType: "time", endValue: 80, strength: { exercise: "Side Plank" } }, { name: "Rest", intensity: "rest", endType: "time", endValue: 90 }]);
    expect(estimateWorkout(blocks).durationS).toBe(45 * 3 + 90 * 3 + (38 + 15 + 45 + 60) * 2 + (80 + 90) * 2);
  });

  it("reads plans written as reps steps back as a prescription", () => {
    const back = prescriptionFromBlocks(strengthToBlocks(workout))!;
    expect(back.map((exercise) => [exercise.name, exercise.sets.length, exercise.restSeconds])).toEqual([["Goblet Squat", 3, 90], ["Dumbbell Bench Press", 2, undefined], ["One-Arm Row", 2, 60], ["Side Plank", 2, 90]]);
    expect(back[0]!.sets[0]).toEqual({ reps: 10, weightKg: 16 });
    expect(back[2]!.sets[0]).toEqual({ reps: 10, weightKg: 13.5, target: { scale: "rir", value: 2 } });
    // The older style: one step per exercise, the block's repeat as the number of sets.
    expect(prescriptionFromBlocks([{ repeat: 3, steps: [{ endType: "reps", endValue: 5, strength: { exercise: "Back squat", weightKg: 100 } }] }])).toEqual([
      { name: "Back squat", sets: [{ reps: 5, weightKg: 100 }, { reps: 5, weightKg: 100 }, { reps: 5, weightKg: 100 }] },
    ]);
    expect(prescriptionFromBlocks([{ steps: [{ endType: "time", endValue: 600, intensity: "active" }] }])).toBeNull();
    expect(flattenBlocks(strengthToBlocks(workout)).filter((step) => step.strength)).toHaveLength(9);
  });

  it("tells how sets are logged when the library does not say", () => {
    expect(trackingTypeOf(workout[0]!)).toBe("weight_reps");
    expect(trackingTypeOf(workout[3]!)).toBe("duration");
    expect(trackingTypeOf({ name: "Push-up", sets: [{ reps: 10 }] })).toBe("bodyweight_reps");
    expect(trackingTypeOf({ name: "Sled", sets: [{ distanceM: 20, weightKg: 60 }] })).toBe("weight_distance");
  });
});
