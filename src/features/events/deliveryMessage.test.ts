import { describe, expect, it } from "vitest";
import { deliveryMessage } from "./deliveryMessage";

const options = [{ id: "allow", label: "Allow once" }];

describe("deliveryMessage", () => {
  it("says nothing while the question can be answered", () => {
    expect(deliveryMessage({ status: "pending", options })).toBe("");
  });

  it("names the chosen option while it is being sent", () => {
    expect(deliveryMessage({ status: "sending", submitted: { answer: "allow" }, options })).toBe('Sending your answer "Allow once"...');
  });

  it("does not claim that an uncertain answer arrived or invite another one", () => {
    expect(deliveryMessage({ status: "uncertain", submitted: { answer: "allow" }, options })).toBe(
      'It is unknown whether your answer "Allow once" was delivered. Choux will not send it again. Dismiss this notice, then check whether the agent is still waiting.',
    );
  });

  it("describes a cancellation as one", () => {
    expect(deliveryMessage({ status: "uncertain", submitted: { cancelled: true }, options })).toContain("whether your cancellation was delivered");
  });
});
