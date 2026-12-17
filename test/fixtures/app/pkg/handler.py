from .db import Repo, connect
from . import db
import os, requests

class Handler(Repo):
    def handle(self, req):
        self.save(req)
        return connect(req)
def _private(): pass
