# Step error exits

A terminal failure of a task, sub-flow, map or approval can continue through
`onError.next`. Retries finish first. A map body's step and the run's `onFailure`
task cannot have this exit. A run's time limit and cancellation are never caught. `TIMER_TRANSITION_FAILED`
and `MAP_RESULT_TOO_LARGE` are not caught either.
The ordinary `next` runs on success; the error exit runs on failure. They may
name the same step. The run page shows a caught failure as **Failed, handled**
and shows the error path taken. The run result remains the engine's result,
including when a later step on that path fails.

**Before you start:** Publish a function named `example-payment` in your workspace
and replace that ID below. Use a test payment provider and a test mailbox.

Always branch on the error code first. `AMBIGUOUS_INVOKE`, `LEASE_EXPIRED` and
`TASK_TIMEOUT` mean the payment **may have happened**. Ask the person to check its
status before trying again; do not tell them that it failed. Error expression
data offers `code` and `nodeId` (and `index` for a map), never the error text.
A step that succeeded has no `error` field. Reading an absent field, including
`nodes.<id>.error` for a successful step or one without a caught failure, returns
`INVALID_EXPRESSION`. Guard access with `has(nodes.<id>.error)`; it is false
when the step succeeded or never ran. Read `error` only on the matching branch
or side of a conditional expression.
Expression suggestions offer `nodes.<id>.error.code` for steps with an error exit.

```yaml example=payment-error-exit
apiVersion: v1.0
name: Payment with a safe notification
nodes:
  - id: payment
    type: task
    taskType: functions.invoke
    input:
      actionId: example-payment
      params:
        paymentReference: example-payment-reference
    onError:
      next: checkPaymentCode
  - id: checkPaymentCode
    type: branch
    arms:
      - when: 'nodes.payment.error.code in ["AMBIGUOUS_INVOKE", "LEASE_EXPIRED", "TASK_TIMEOUT"]'
        next: tellPersonToCheck
    default: tellPersonFailed
  - id: tellPersonToCheck
    type: task
    taskType: email.send
    input:
      to: [person@example.invalid]
      subject: Check the payment status
      body: The payment may have happened. Check its status before trying again.
  - id: tellPersonFailed
    type: task
    taskType: email.send
    input:
      to: [person@example.invalid]
      subject: The payment failed
      body: The payment failed. Please review it before trying again.
```

**Input to try:**

```json example-input=payment-error-exit
{}
```

**Expected result:** Success sends no failure notification. A definitive failure
notifies the person that the payment failed. An unknown outcome asks the person
to check its status, without claiming failure.

## Editing an error exit

Select a step with Enter on the canvas. In **If this step fails**, choose the
next step, or choose no error exit to remove it. The error connection has a dashed
line and its own label. Canvas **Undo** and **Redo** restore the entire document;
Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z work on the canvas and the exit selector. Text fields
and the YAML editor keep their own text undo behavior.

The YAML view includes `onError`, so copying or importing the document preserves
it. Changing a step's display name keeps its ID, connections and
`nodes.<id>.error.code` expressions. Deleting the target removes incoming normal
and error connections. As with other expression references, review expressions
that refer to a deleted step before publishing.

## Publication and rollback

The executor translates definitions at publication and also when admitting a
published version at start. The engine executes the accepted immutable plan.
Before reverting console and executor support, republish flows using error exits
without those exits; a reverted executor can refuse them during start admission.
This feature is for falcone-staging with falcone-workflow #487 (`fbc5be1`).
