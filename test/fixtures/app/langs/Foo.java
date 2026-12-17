package com.acme;
import com.acme.Bar;
public class Foo extends Bar implements Runnable { public void run() { new Bar().go(); } }
