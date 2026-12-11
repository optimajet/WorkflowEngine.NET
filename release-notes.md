## Release overview

Workflow Engine 23.0.2 is a patch for loop execution and persistence in the Loops Plugin. It also
corrects directory query results in the Files Plugin and fixes loop editing and canvas translations
in the [Workflow Designer](https://docs.workflowengine.io/evaluate/workflow-engine-features/workflow-designer/).

## Why update

- The runtime catches an invalid step when an integer or DateTime loop starts or restarts.
- When a directory query writes results to several groups of
  [process parameters](https://docs.workflowengine.io/get-started/concepts/parameter/), later groups no longer overwrite earlier results.
- A state and a command with the same name can each display their own
  [translation](https://docs.workflowengine.io/get-started/concepts/localization/) on the Designer canvas.

## Update instructions

Update the Workflow Engine packages your application uses, including Core and the Files Plugin where
applicable, to **23.0.2**. Update the Designer assets to the same version. If you are upgrading from
before 23.0.0, also follow the [23.0.0 update instructions](https://docs.workflowengine.io/release-notes/23.0.0/#update-instructions).

### Check running DateTime loops

Before upgrading, check schemes and running loops for DateTime steps that repeat a unit. For example,
an incrementing loop with the step `1d2d` now advances three days instead of one, including when a
saved loop resumes. From a saved value of January 3, its next value is January 6. Check the remaining
iteration dates and expected completion date against the schedule you intended.

### Check foreach inputs

- Check schemes that use `StartLoopForeachFromParameter` with sets or custom enumerables. The loop
  can now run once per item in a source it previously skipped. Confirm that these iterations are
  intended and supply a nonblank parameter name and a string or enumerable value.
- When editing literal foreach values in the Designer, choose a nonempty **Separator** that does
  not occur in any value. The form splits values wherever that separator occurs.

## Release changelog

### Bug fixes

- **Loops Plugin.** `StartLoopFor` validates the first step for integer and DateTime loops. If a
  later step overflows, the loop has no next counter. DateTime steps add repeated units together,
  and DateTime counters retain their precision when saved and restored.
- **Loops Plugin.** `GetLoopPrevCounterValueAsync` calculates the previous index and value without
  changing the current counter. For an unknown loop name, the [ProcessInstance](https://docs.workflowengine.io/get-started/concepts/process-instance/) loop extensions
  return `LoopState.NotCorrect` for state queries and `null` for counter queries. State-changing
  calls throw `ArgumentException` with the missing name.
- **Loops Plugin.** `StartLoopForeachFromParameter` accepts strings and enumerable sources and
  reports missing or unsupported inputs.
- **Loops Plugin.** System.Text.Json can write and read back integer, DateTime and foreach loops,
  including dictionaries of those loop types. After JSON persistence, `LoopCounter.GetValue<T>()`
  can restore complex foreach values.
- **Files Plugin.** `DirectoryGetFiles` and `DirectoryGetDirectories` keep each mapping group's
  results in its own output parameters.
- **Workflow Designer.** The foreach form lets you edit the **Separator** used to save and reopen
  values. The for-loop form checks literal steps. You can type a supported interval or an expression
  that references a process parameter directly into the DateTime **Step** field.
- **Workflow Designer.** The canvas matches translations by object type and name for states,
  commands, actions and condition actions. Activity labels display the stored activity name.

## Frequently asked questions

**Which running loops should I check before upgrading?**

Check DateTime loops whose saved step repeats a unit. Use the
[running-loop example](#check-running-datetime-loops) to check the next iteration and remaining schedule.

**Can I still use an empty collection as a foreach source?**

Yes. An empty collection produces zero iterations. A missing parameter, a null value or an
unsupported scalar causes `StartLoopForeachFromParameter` to report an error.

**How do I save edits to a foreach object restored from JSON?**

If `GetValue<T>()` creates an object from an untyped JSON value, assign the edited object back to
`LoopCounter.Value` before saving the loop.
