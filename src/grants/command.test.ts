import { expect, test } from "bun:test";
import { SOCKET_ENV, TOKEN_ENV, TOKEN_FILE_ENV } from "../daemon/relay";
import { confirmAction, requireTerminal } from "./command";

test("both terminal descriptors are required and even empty tool markers are refused", () => {
  for (const stdin of [false, true]) {
    for (const stdout of [false, true]) {
      if (!stdin || !stdout) expect(() => requireTerminal(stdin, stdout, {})).toThrow("TTY");
    }
  }
  for (const name of ["KMALU_AGENT", "KMALU_ROLE", TOKEN_ENV, SOCKET_ENV, TOKEN_FILE_ENV]) {
    expect(() => requireTerminal(true, true, { [name]: "" })).toThrow(name);
  }
  expect(() => requireTerminal(true, true, { KMALU_MOUSE: "1" })).not.toThrow();
});

test("confirmation requires the displayed phrase and a complete line from the controlling terminal", () => {
  const output: string[] = [];
  const prompt = (input: () => string) => confirmAction("exact action", "grant demo", s => output.push(s), input);
  expect(() => prompt(() => { throw Error("unavailable"); })).toThrow("/dev/tty");
  expect(output[0]).toContain("exact action");
  expect(output[0]).toContain('"grant demo"');
  for (const bad of ["", "grant demo", "yes\n", " grant demo\n", "grant other\n", "grant demo\nsecond\n"])
    expect(() => prompt(() => bad)).toThrow("confirmation failed");
  expect(() => prompt(() => "grant demo\n")).not.toThrow();
});
