import { expect, test } from "bun:test";
import { lgtmPrs } from "./daemon";

test("lgtm approves single PRs and lists after one lgtm", () => {
  expect(lgtmPrs("lgtm 12")).toEqual(["12"]);
  expect(lgtmPrs("LGTM #12")).toEqual(["12"]);
  expect(lgtmPrs("lgtm acme/app#4")).toEqual(["acme/app#4"]);
  expect(lgtmPrs("lgtm 33 and 37")).toEqual(["33", "37"]);
  expect(lgtmPrs("lgtm 33, 37 & acme/app#4")).toEqual(["33", "37", "acme/app#4"]);
  expect(lgtmPrs("lgtm 33 37")).toEqual(["33", "37"]);
  expect(lgtmPrs("lgtm 22, lgtm 24")).toEqual(["22", "24"]);
  expect(lgtmPrs("lgtm 7, approve 7")).toEqual(["7"]);
  expect(lgtmPrs("lgtm 7 then wait 2 hours")).toEqual(["7"]);
  expect(lgtmPrs("not lgtm-ish 5, see 12")).toEqual([]);
  expect(lgtmPrs("looks good to me")).toEqual([]);
});
