mod shapes;
use crate::shapes::Circle;
pub struct App;
impl App { pub fn run(&self) { let c = Circle::new(); c.area(); } }
